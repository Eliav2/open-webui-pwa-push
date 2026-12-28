"""Web Push end to end: real Google Chrome, the real push service (FCM), the
Cloudflare Worker example under `wrangler dev`, a throwaway Open WebUI.

    e2e/stack.sh up <run_dir> <openclaw_pipe.py build>
    E2E_RUN=<run_dir> WEB_PUSH_E2E=1 xvfb-run -a uv run --with playwright==1.64.0 --with pytest pytest -q e2e/test_web_push_e2e.py
    e2e/stack.sh down <run_dir>

Push needs Google Chrome (Chromium builds have no push service), a persistent
profile and background networking, so this runs headed under Xvfb. Every wait
is on state: a service worker decision (`oc-push` message), a notification,
a saved subscription. None waits on time.
"""
import base64
import collections
import contextlib
import hashlib
import http.server
import itertools
import json
import os
import re
import socket
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import warnings

import past_this_script
import profiles
import pytest

# Runs only against a stack this machine started (stack.sh up); the unit job skips it.
if not os.environ.get("WEB_PUSH_E2E"):
    pytest.skip("set WEB_PUSH_E2E=1 with e2e/stack.sh up", allow_module_level=True)
from playwright.sync_api import Error as PlaywrightError, TimeoutError as PlaywrightTimeout, sync_playwright  # noqa: E402

OWUI = os.environ.get("E2E_OWUI", "http://127.0.0.1:18780")
BASE = os.environ.get("E2E_BASE", "http://localhost:18787")   # the Worker
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
CHROME = os.environ.get("E2E_CHROME", "/usr/bin/google-chrome")
CONTEXT_GONE = "Execution context was destroyed"   # Playwright's word for a page that unloaded under an evaluate
WAIT_MS = 60000  # a safety net for each state wait, never expected to expire
DIAG_LOG_S = 300    # push_diagnostics: the function's log lines of the last 5 minutes
DIAG_CHARS = 6000   # and at most this much of each chrome:// page
FINGERPRINT_CHARS = 32   # openclaw_web_push.py's: the same fingerprints as its `gone` valve
CHAT_LOAD_DELAY_MS = 200  # chat F arrives just after the reply is in the box (inside Open WebUI's 500 ms draft-save debounce)
MENU_DRAWN_WAIT_MS = 500  # a few frames: the script adds its item on the frame after the menu appears
DRAFT_RESTORE_WAIT_MS = 4000  # Open WebUI has loaded the chat and handled its own draft by then
SECRETS = ("STUB-SECRET-REPLY", "PIPE-SECRET-REPLY")


# Open WebUI 0.14.2+ signs a browser in with a cookie its scripts cannot read, and a token lasts 15 minutes. A token here is the
# name of a signed-in user: api() sends that user's latest one, sign_in() signs a browser in as them with the real form.
SIGNED_IN = {}   # the token first given -> {cred, token (the latest), at}
RENEW_TOKEN_S = 600
SIGN_PATHS = ("/api/v1/auths/signin", "/api/v1/auths/signup")


def live_token(token):
    user = SIGNED_IN.get(token)
    if not user:
        return token
    if time.time() - user["at"] > RENEW_TOKEN_S:
        cred = {k: user["cred"][k] for k in ("email", "password")}
        user.update(token=request_api(SIGN_PATHS[0], cred)["token"], at=time.time())
    return user["token"]


def api(path, body=None, token=None, method=None):
    answer = request_api(path, body, live_token(token), method)
    if path in SIGN_PATHS:
        SIGNED_IN[answer["token"]] = {"cred": body, "token": answer["token"], "at": time.time()}
    return answer


# Open WebUI takes 15 sign-ins of one account in this minute and the three before it (routers/auths.py signin_rate_limiter,
# utils/rate_limit.py), then answers 429. The suite signs its admin in for nearly every test: it waits before that.
SIGN_INS, SIGN_IN_LIMIT, SIGN_IN_MINUTES, MINUTE_S = collections.defaultdict(list), 15, 4, 60


def before_sign_in(email, sleep=time.sleep):
    """Waits until this sign-in is one the server takes, and counts it."""
    while True:
        minute = int(time.time()) // MINUTE_S
        recent = [m for m in SIGN_INS[email] if m > minute - SIGN_IN_MINUTES]
        if len(recent) < SIGN_IN_LIMIT:
            SIGN_INS[email] = [*recent, minute]
            return
        sleep(1)


def signed_in_now(email):
    """That sign-in has been answered: the server counted it in this minute at the latest. Counted by when it was sent, one sent
    at the end of a minute would be forgotten here a minute before the server forgets it, and one too many would go."""
    SIGN_INS[email][-1] = int(time.time()) // MINUTE_S


def sign_in(ctx, token):
    """Signs this browser in as that user the way a person does: Open WebUI's own form. Without our two scripts, so a
    test still sees their first load. Returns the page, empty."""
    cred = SIGNED_IN[token]["cred"]
    page = ctx.pages[0] if ctx.pages else ctx.new_page()
    ours = re.compile(r"/(oc-sw|static/loader)\.js$")
    ctx.route(ours, lambda route: route.abort())
    try:
        page.goto(BASE + "/auth")
        page.locator("#email").fill(cred["email"])
        page.locator("#password").fill(cred["password"])
        before_sign_in(cred["email"], lambda s: page.wait_for_timeout(s * 1000))
        with page.expect_response(lambda r: urllib.parse.urlsplit(r.url).path == SIGN_PATHS[0], timeout=WAIT_MS) as answer:
            page.locator("button[type=submit]").first.click()
        # Refused (429: too many in these minutes, also by another run on this stack): said here, not as a page that never comes.
        assert answer.value.ok, f"sign-in refused: {answer.value.status} {answer.value.text()}"
        page.wait_for_url(lambda url: "/auth" not in url, timeout=WAIT_MS)
        signed_in_now(cred["email"])
        page.locator("#chat-input").wait_for(timeout=WAIT_MS)
        page.goto("about:blank")
    finally:
        ctx.unroute(ours)
    return page


def request_api(path, body=None, token=None, method=None):
    if path == SIGN_PATHS[0]:
        before_sign_in(body["email"])
    req = urllib.request.Request(OWUI + path, data=json.dumps(body).encode() if body is not None else None,
                                 method=method or ("POST" if body is not None else "GET"),
                                 headers={"Content-Type": "application/json",
                                          **({"Authorization": "Bearer " + token} if token else {})})
    with urllib.request.urlopen(req, timeout=120) as r:
        if path == SIGN_PATHS[0]:
            signed_in_now(body["email"])
        return json.loads(r.read() or "null")


@pytest.fixture(scope="module")
def owui():
    # The stack's first user is its admin; a later run signs in as it.
    cred = {"email": "admin@e2e.example.com", "password": "e2e-pass-1"}
    try:
        token = api("/api/v1/auths/signin", cred)["token"]
    except urllib.error.HTTPError:
        token = api("/api/v1/auths/signup", {"name": "E2E", **cred})["token"]
    # The admin's "What's New" dialog would cover the page: mark this version seen.
    api("/api/v1/users/user/settings/update", {"ui": {"showChangelog": False}}, token)
    # Open WebUI keeps sign-up in its saved config (the env var is only the first default):
    # on, with new accounts as plain users, for the sign-up test.
    cfg = api("/api/v1/auths/admin/config", token=token)
    if not cfg["ENABLE_SIGNUP"] or cfg["DEFAULT_USER_ROLE"] != "user":
        api("/api/v1/auths/admin/config", {**cfg, "ENABLE_SIGNUP": True, "DEFAULT_USER_ROLE": "user"}, token)
    have = {f["id"] for f in api("/api/v1/functions/", token=token)}
    for fid, name, path in (("web_push", "Web Push", os.path.join(ROOT, "openclaw_web_push.py")),
                            ("stub", "Stub", os.path.join(HERE, "stub_pipe.py")),
                            ("slow", "Slow", os.path.join(HERE, "slow_pipe.py")),
                            ("stream", "Stream", os.path.join(HERE, "stream_pipe.py")),
                            ("openclaw_gateway", "OpenClaw", os.path.join(HERE, "fake_openclaw_pipe.py"))):
        form = {"id": fid, "name": name, "content": open(path).read(), "meta": {"description": name}}
        api(f"/api/v1/functions/id/{fid}/update" if fid in have else "/api/v1/functions/create", form, token)
        if not api(f"/api/v1/functions/id/{fid}", token=token)["is_active"]:
            api(f"/api/v1/functions/id/{fid}/toggle", {}, token)
    api("/api/v1/functions/id/web_push/valves/update",
        {"VAPID_PRIVATE_KEY_FILE": "/mnt/keys/vapid_private.pem", "VAPID_SUBJECT": "mailto:e2e@example.com"}, token)
    return token


FOLDERS_MADE = []   # (token, folder id): a test's folders, deleted after it


def make_folder(token, name, parent_id=None):
    """A folder for this test only: a stack used before keeps none of its tests' folders (the sidebar would grow with
    every run, and its last folders' menus open below the window)."""
    folder = api("/api/v1/folders/", {"name": name, **({"parent_id": parent_id} if parent_id else {})}, token)
    FOLDERS_MADE.append((token, folder["id"]))
    return folder


@pytest.fixture(autouse=True)
def folders_go():
    yield
    while FOLDERS_MADE:   # the last made first: a folder inside another before it
        token, fid = FOLDERS_MADE.pop()
        try:
            api(f"/api/v1/folders/{fid}", token=token, method="DELETE")
        except urllib.error.HTTPError:
            pass   # gone with the folder it was in


def new_chat(token, model, title):
    """A saved chat with a user message and the assistant message to answer it."""
    u, a = str(uuid.uuid4()), str(uuid.uuid4())
    msgs = {u: {"id": u, "role": "user", "content": "hi", "parentId": None, "childrenIds": [a]},
            a: {"id": a, "role": "assistant", "content": "", "parentId": u, "childrenIds": [], "model": model}}
    chat = api("/api/v1/chats/new", {"chat": {"title": title, "models": [model],
                                              "history": {"messages": msgs, "currentId": a},
                                              "messages": list(msgs.values())}}, token)
    return chat["id"], a


def reply(token, model, chat_id, message_id):
    """The chat request the page sends; Open WebUI answers in a background task."""
    return api("/api/chat/completions", {"model": model, "messages": [{"role": "user", "content": "hi"}],
                                         "chat_id": chat_id, "id": message_id, "session_id": "e2e",
                                         "stream": True}, token)


VALVES_READ = "/api/v1/functions/id/web_push/valves/user"   # where 0.6.0 kept the state: only read now
SETTINGS = "/api/v1/users/user/settings"
STATE_KEY = "web_push:web_push"   # the function's state in the user's settings (ELI-442)


def state(token):
    """The function's state for the user, as the function and the page read it: its key in the user's
    settings over what 0.6.0 kept in the user valves (a fresh Open WebUI has none of those)."""
    return {**(api(VALVES_READ, token=token) or {}), **(api(SETTINGS, token=token).get(STATE_KEY) or {})}


def put_state(token, change):
    """Change some fields of the state; the rest of the user's settings is not sent."""
    api(SETTINGS + "/update", {STATE_KEY: {**state(token), **change}}, token)


def subscriptions(token, page):
    """This browser's entries in the user's subscription list."""
    device = page.evaluate("() => localStorage.getItem('ocPushDevice')")
    return [s for s in json.loads(state(token).get("subscriptions") or "[]") if s.get("device") == device]


# The service worker's decisions this tab was told of, kept across its loads: the page may reload by itself (into a
# chat's fresh copy, oc-push.js reloadFresh) between a decision and the test's look at it.
SEEN_KEY = "ocE2eSeen"
DECISIONS = f"""(() => {{ let seen = [];
  try {{ seen = JSON.parse(sessionStorage.getItem('{SEEN_KEY}') || '[]'); }} catch (_) {{}}
  window.ocPushSeen = seen;
  navigator.serviceWorker.addEventListener('message', (e) => {{ if (!e.data || e.data.type !== 'oc-push') return;
    window.ocPushSeen.push(e.data);
    try {{ sessionStorage.setItem('{SEEN_KEY}', JSON.stringify(window.ocPushSeen)); }} catch (_) {{}} }});
  navigator.serviceWorker.startMessages(); }})();"""
NOTES = "async () => (await (await navigator.serviceWorker.ready).getNotifications()).map(n => ({title: n.title, body: n.body, tag: n.tag, url: n.data && n.data.url, icon: n.icon, badge: n.badge}))"
CLEAR = "async () => (await (await navigator.serviceWorker.ready).getNotifications()).forEach(n => n.close())"


# A push to a just-saved subscription can come NEW_TOKEN_SETTLE_S late: FCM refuses a brand-new token
# for a few seconds and the function sends that notification again once the token is this old.
NEW_TOKEN_SETTLE_S = int(re.search(r"^NEW_TOKEN_SETTLE_S = (\d+)$", open(os.path.join(ROOT, "openclaw_web_push.py")).read(),
                                   re.M).group(1))
PUSH_DELIVERY_S = 30   # FCM to Chrome once it has taken the token: a safety net, never expected to expire
PUSH_WAIT_MS = (NEW_TOKEN_SETTLE_S + PUSH_DELIVERY_S) * 1000


def seen_for(page, chat_id, n=1):
    try:
        page.wait_for_function("([c, n]) => (window.ocPushSeen || []).filter(d => d.payload.chat_id === c).length >= n",
                               arg=[chat_id, n], timeout=PUSH_WAIT_MS)
    except Exception:
        print(push_diagnostics(page))
        raise
    return page.evaluate("(c) => window.ocPushSeen.filter(d => d.payload.chat_id === c)", chat_id)


def fingerprint(endpoint):
    """A push endpoint, short and comparable, without the token itself in the output."""
    return hashlib.sha256(endpoint.encode()).hexdigest()[:FINGERPRINT_CHARS] if endpoint else "none"


def token_of(page):
    """The token (its name here) of the user this page is signed in as."""
    email = page.evaluate("() => fetch('/api/v1/auths/').then((r) => r.json()).then((u) => u.email)")
    return next(t for t, user in SIGNED_IN.items() if user["cred"]["email"] == email)


def push_diagnostics(page):
    """A push that never came: Chrome's own view of push (its registrations and their log, what it
    received) and of the service workers, with this page's subscription, for the failure's output."""
    endpoint = page.evaluate(ENDPOINT)
    st = state(token_of(page))
    saved = json.loads(st.get("subscriptions") or "[]")
    out = ["--- push diagnostics", "page subscription: " + fingerprint(endpoint),
           "saved subscriptions: " + ", ".join(fingerprint(x["endpoint"]) for x in saved),
           "gone (the function's 404/410s): " + ", ".join(json.loads(st.get("gone") or "[]")),
        "function log: " + "\n".join(l for l in owui_log(time.time() - DIAG_LOG_S).split("\n") if "web push" in l)]
    for url in ("chrome://gcm-internals", "chrome://serviceworker-internals"):
        tab = page.context.new_page()
        try:
            tab.goto(url)
            tab.wait_for_function("() => document.body.innerText.length > 0", timeout=WAIT_MS)
            out += ["--- " + url, tab.evaluate("() => document.body.innerText")[:DIAG_CHARS]]
        except Exception as e:
            out.append(f"--- {url}: {e}")
        finally:
            tab.close()
    return "\n".join(out)


def behind(ctx, page):
    """Another tab in front, so Open WebUI's page loses focus, as on a phone's home screen. A real
    tab through CDP, with Playwright's focus emulation off (it keeps every page focused). Call the result again to
    put it in front again. Each CDP session is detached once used: one left attached to the page
    undoes ctx.set_offline on its next load (navigator.onLine true, so no offline pill)."""
    cdp = ctx.new_cdp_session(page)
    tab = cdp.send("Target.createTarget", {"url": "about:blank"})["targetId"]
    cdp.detach()
    def front():
        s = ctx.new_cdp_session(page)
        try:
            s.send("Emulation.setFocusEmulationEnabled", {"enabled": False})   # bring_to_front turns it on again
            s.send("Target.activateTarget", {"targetId": tab})
            page.wait_for_function("() => !document.hasFocus()", timeout=WAIT_MS)
        finally:
            s.detach()
        worker_sees(ctx, focused=False)
    front()
    return front


def worker_sees(ctx, focused):
    """Waits until the service worker's own view of the window clients (what its push handler reads, web/oc-sw.js: a client that is
    focused and visible) says Open WebUI is in front (focused=True) or not. The page's document.hasFocus() can change before the
    worker's clients do (ELI-611): a push in between was judged on the old view."""
    check = ("async (want) => { const w = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });"
             " return w.some((c) => c.focused && c.visibilityState === 'visible') === want; }")
    end = time.time() + WAIT_MS / 1000
    while time.time() < end:
        for sw in ctx.service_workers:
            try:
                if sw.evaluate(check, focused):
                    return
            except PlaywrightError:
                pass                     # a worker being replaced: ask the next one / again
        time.sleep(STATE_POLL_S)        # a poll of a state the worker holds, as settled() does for the page
    raise AssertionError(f"the service worker never saw Open WebUI {'in front' if focused else 'behind'}")


STATE_POLL_S = 0.3   # a poll of a state the page holds, never a wait for time


def settled(page, check, arg=None):
    """Waits until an async check in the page is true. Playwright's wait_for_function does not
    wait for a Promise (a Promise is truthy), so a check on caches is polled here instead."""
    end = time.time() + WAIT_MS / 1000
    while time.time() < end:
        try:
            if page.evaluate(check, arg):
                return
        except PlaywrightError as e:
            # The document unloaded under the check (Open WebUI reloads itself when a chunk of its app failed to load):
            # the state is the next document's to answer, so ask again.
            if CONTEXT_GONE not in str(e):
                raise
        time.sleep(STATE_POLL_S)
    print(sw_diagnostics(page))
    raise AssertionError("never settled: " + check[:120])


def controlled(page):
    """Waits until the service worker controls the page (its first load ran before it did). The
    worker claims the pages open when it activates (oc-sw.js clients.claim()); a document that
    began loading before then and came after the claim (a reload of a page whose app failed to
    load) is controlled only from its next navigation, as the service worker lifecycle defines."""
    try:
        settled(page, "() => navigator.serviceWorker.getRegistration('/').then((r) => !!(r && r.active))")
        if not page.evaluate("() => !!navigator.serviceWorker.controller"):
            note("controlled", "an active worker, this document not claimed: its next navigation")
            page.reload()
        page.wait_for_function("() => !!navigator.serviceWorker.controller", timeout=WAIT_MS)
    except Exception:
        print(sw_diagnostics(page))
        raise


SW_STATE = """async () => { const r = await navigator.serviceWorker.getRegistration('/');
  const w = (x) => x && {state: x.state, url: x.scriptURL};
  return JSON.stringify({controller: w(navigator.serviceWorker.controller), active: w(r?.active),
    waiting: w(r?.waiting), installing: w(r?.installing), caches: await caches.keys(),
    registrations: (await navigator.serviceWorker.getRegistrations()).length,
    ocPushState: window.ocPushState ?? null, visible: document.visibilityState, url: location.href}); }"""


def sw_diagnostics(page):
    """A service worker that never settled (or a page it never updated): the page's view of its
    registration and caches, and Chrome's (each version's status, its clients, running or not)."""
    out = ["--- service worker diagnostics"]
    try:
        out.append("page: " + page.evaluate(SW_STATE))
    except Exception as e:
        out.append(f"page: {e}")
    tab = page.context.new_page()
    try:
        tab.goto("chrome://serviceworker-internals")
        tab.wait_for_function("() => document.body.innerText.length > 0", timeout=WAIT_MS)
        out.append(tab.evaluate("() => document.body.innerText")[:DIAG_CHARS])
    except Exception as e:
        out.append(f"serviceworker-internals: {e}")
    finally:
        tab.close()
    return "\n".join(out)


def ready(page):
    page.wait_for_function("() => window.ocPushState !== undefined", timeout=WAIT_MS)
    return page.evaluate("() => window.ocPushState")


def device_on(page):
    """This device gets notifications: subscribed here, and the server has that subscription. A device
    turned on before the page kept that wish says "needs-enable" until its first chat."""
    state_now, endpoint = ready(page), page.evaluate(ENDPOINT)
    saved = [x["endpoint"] for x in json.loads(state(token_of(page)).get("subscriptions") or "[]")]
    assert state_now in ("kept", "saved", "needs-enable") and endpoint in saved, (state_now, fingerprint(endpoint), len(saved))
    return True


def enable_here(page):
    """What the bell's tap does on a device with no subscription (enableHere), the permission already given."""
    got = page.evaluate("() => window.ocPushEnable().then((s) => { window.ocPushState = s; return s; })")
    assert got == "saved", got


# chrome://gcm-internals is Chrome's own view of its push connection. A fresh profile checks in with
# Google, then its first connection is often refused (LOGIN_FAILURE) and retried after a backoff of about
# 20 s, so a push sent right after `subscribe()` resolves can find no live connection. The page shows the
# connection state, the apps registered with it and a newest-first connection log; a push can arrive once
# the state is CONNECTED, this origin's app is registered, and the newest log entry is a success (the log
# only holds events from after this tab opened: an empty one means the connection was already up).
GCM_LIVE = r"""(origin) => {
  const t = document.body.innerText;
  const log = (t.split(/Connection Log\s+Time\s+Event\s+Details\s+/)[1] || '').split('\n')[0];
  return /Connection State\s+CONNECTED/.test(t) && ((t.match(/Registered App Ids\t([^\n]*)/) || [])[1] || '').includes('wp:' + origin + '/') && (log === '' || log.startsWith('Registration Log') || /Connection succeeded/.test(log));
}"""


def push_connection_live(ctx, origin):
    """Waits until Chrome can receive a push for `origin`. Call it after every new subscription,
    before the server sends: FCM keeps a message for a registered device, but only a connected one
    receives it, and the first connection of a new profile can take a backoff to come up."""
    tab = ctx.new_page()
    try:
        tab.goto("chrome://gcm-internals")
        try:
            settled(tab, GCM_LIVE, origin)
        except AssertionError:
            print("Chrome's push connection never came up:", tab.evaluate("() => document.body.innerText")[:2500])
            raise
    finally:
        tab.close()


# Google's push service, as Chrome and the function reach it: Chrome registers (android.clients.google.com) and keeps
# its push connection (mtalk.google.com:5228), the function sends (fcm.googleapis.com). Unreachable, a test that needs
# a real push waits out every one of its state waits (minutes each): it fails at once instead, saying why.
PUSH_SERVICE = (("android.clients.google.com", 443), ("mtalk.google.com", 5228), ("fcm.googleapis.com", 443))
PUSH_PROBE_S = 10   # a TCP connect to each: the probe's own limit, not a wait for push


@pytest.fixture(scope="module")
def push_service():
    """A precondition of the tests that need a real push: this host reaches Google's push service."""
    down = []
    for host, port in PUSH_SERVICE:
        try:
            socket.create_connection((host, port), timeout=PUSH_PROBE_S).close()
        except OSError as e:
            down.append(f"{host}:{port} ({e})")
    if down:
        pytest.fail("the push service is unreachable from this host: " + ", ".join(down) + ". The real-push tests need "
                    "outbound access to Google's push service (FCM); the others run without it.", pytrace=False)


@pytest.fixture(scope="module")
def pw():
    with sync_playwright() as p:
        yield p


TRACE_MAX = 300   # the page events a failed test reports (the last ones)
TRACE = collections.deque(maxlen=TRACE_MAX)
PENDING = {}      # the page's requests with no answer yet -> their url
TRACED = []       # the pages traced (the module's browser page stays across tests)
SW_PENDING = {}   # the service workers' own requests with no answer yet -> when and what


def note(kind, detail):
    TRACE.append(f"{time.time():.3f} {kind} {detail}")


def asked(r):
    return f"{time.time():.3f} {r.method} {r.url}"


def trace_workers(ctx):
    """The service workers' own requests (to the network), beside the pages'."""
    def started(r):
        if r.service_worker is not None:
            SW_PENDING[r] = asked(r)
    def failed(r):
        if SW_PENDING.pop(r, None) is not None:
            note("sw.failed", f"{r.method} {r.url} {r.failure}")
    ctx.on("request", started)
    ctx.on("requestfinished", lambda r: SW_PENDING.pop(r, None))
    ctx.on("requestfailed", failed)


def trace(page):
    """A page's loads, failed requests and errors, for the report of a test that fails."""
    def navigated(frame):
        if frame == page.main_frame:
            note("nav", frame.url)
    def failed(r):
        PENDING.pop(r, None)
        note("failed", f"{r.method} {r.url} {r.failure}")
    def answered(res):
        # A chat's reads: which copy each got (the kept one is marked), and from whom.
        if TRACED_READS.search(urllib.parse.urlsplit(res.url).path):
            h = res.headers
            note("answer", f"{res.status} {res.request.method} {res.url} sw={res.from_service_worker}"
                           f" {TRACE_HEADERS}={[h.get(k) for k in TRACE_HEADERS.split(',')]}")
    def console(m):
        if m.type in ("error", "warning"):
            note("console." + m.type, m.text[:TRACE_TEXT])
    TRACED.append(page)
    page.on("framenavigated", navigated)
    page.on("domcontentloaded", lambda p: note("domcontentloaded", p.url))
    page.on("load", lambda p: note("load", p.url))
    page.on("request", lambda r: PENDING.__setitem__(r, asked(r)))
    page.on("requestfinished", lambda r: PENDING.pop(r, None))
    page.on("requestfailed", failed)
    page.on("console", console)
    page.on("pageerror", lambda e: note("pageerror", str(e)[:TRACE_TEXT]))
    page.on("response", answered)


TRACE_TEXT = 300   # characters kept of a message
TRACED_READS = re.compile(r"^/api/(v1/chats/[\w-]+|tasks/chat/[\w-]+)$")   # a chat's own reads
OK_ACCESS = re.compile(r'" [23]\d\d\s*$')   # a uvicorn access line that answered 2xx / 3xx
OWUI_LOG_LINES = 400
TRACE_HEADERS = "x-oc-kept,x-oc-open"   # oc-sw.js KEPT_HEADER, OPEN_READ


@pytest.fixture(autouse=True)
def page_trace(request):
    """On a failure: what the pages did last, what they still wait for, and their service worker."""
    TRACE.clear()
    PENDING.clear()
    SW_PENDING.clear()
    TRACED[:] = [p for p in TRACED if not p.is_closed()]
    started = time.time()
    yield
    rep = getattr(request.node, "rep_call", None)
    if rep is None or not rep.failed:
        return
    # Open WebUI's own side of the test (a 5xx's traceback): CI's "Stack logs" step only keeps the last 300 lines of
    # the whole run, which are another test's by then (main run 50458316422: a valves/user 500 left no server trace).
    print("--- Open WebUI log of this test (access lines of 2xx/3xx left out)")
    lines = [l for l in owui_log(started).splitlines() if not OK_ACCESS.search(l)]
    print("\n".join(lines[-OWUI_LOG_LINES:]) or "(nothing)")
    print("--- page trace (last events)")
    print("\n".join(TRACE))
    print("--- requests still without an answer")
    print("\n".join(PENDING.values()) or "(none)")
    print("--- the service workers' requests still without an answer")
    print("\n".join(SW_PENDING.values()) or "(none)")
    for page in list(TRACED):   # (the diagnostics' own tab joins the list)
        if not page.is_closed():
            print(sw_diagnostics(page))


def chrome(pw, profile=None):
    """Google Chrome with its own new profile (or `profile`, to open it again), as a phone-sized window."""
    ctx = pw.chromium.launch_persistent_context(
        profile or profiles.new_profile(), executable_path=CHROME, headless=False,
        args=["--no-sandbox"], viewport={"width": 390, "height": 844},
        ignore_default_args=["--disable-background-networking", "--disable-component-update", "--disable-sync"])
    ctx.set_default_navigation_timeout(WAIT_MS)   # a load waits as long as any other state here
    ctx.add_init_script(PAGE_READS)
    for page in ctx.pages:
        trace(page)
    ctx.on("page", trace)
    trace_workers(ctx)
    return ctx


@pytest.fixture(scope="module")
def browser(owui, pw):
    ctx = chrome(pw)
    sign_in(ctx, owui)
    ctx.add_init_script(DECISIONS)
    page = ctx.pages[0] if ctx.pages else ctx.new_page()
    yield ctx, page
    ctx.close()


# Open WebUI renews the login on every load and refuses one session's 31st in this minute and the one before (429: the
# sign-in page). The shared browser loads faster than a person does: it signs in anew well before that.
RENEWALS_WATCHED_S, RENEWALS_MAX = 120, int(os.environ.get("E2E_RENEWALS_MAX", "15"))
SIGN_IN_AGAIN = """(cred) => fetch('/api/v1/auths/signin', {method: 'POST', credentials: 'same-origin',
    headers: {'Content-Type': 'application/json'}, body: JSON.stringify(cred)}).then((r) => r.status)"""


@pytest.fixture(autouse=True)
def login_not_worn_out(request):
    if "browser" not in request.fixturenames:
        yield
        return
    ctx, page = request.getfixturevalue("browser")
    if not hasattr(ctx, "oc_renewals"):
        ctx.oc_renewals = []
        ctx.on("request", lambda r: ctx.oc_renewals.append(time.time()) if r.url.endswith("/auths/sessions/refresh/browser") else None)
    if len([t for t in ctx.oc_renewals if t > time.time() - RENEWALS_WATCHED_S]) > RENEWALS_MAX:
        # From the page, over the login it has: without one, even for a moment, the app is signed out and push goes off.
        cred = SIGNED_IN[request.getfixturevalue("owui")]["cred"]
        page.goto(BASE + "/")
        page.locator("#chat-input").wait_for(timeout=WAIT_MS)
        before_sign_in(cred["email"], lambda s: page.wait_for_timeout(s * 1000))
        assert page.evaluate(SIGN_IN_AGAIN, {k: cred[k] for k in ("email", "password")}) == 200
        ctx.oc_renewals.clear()
    yield


def allow_notifications(ctx):
    """What the user's Allow in the prompt does: notifications and push for this origin."""
    ctx.grant_permissions(["notifications"], origin=BASE)
    # The permission lasts as long as this session (detached, it is "default" again), so it stays
    # attached, on a tab of its own: one on the page undoes ctx.set_offline on its next load.
    ctx.new_cdp_session(ctx.new_page()).send("Browser.setPermission", {
        "permission": {"name": "push", "userVisibleOnly": True}, "setting": "granted", "origin": BASE})


@pytest.fixture(scope="module")
def subscribed(owui, browser, push_service):
    """The browser has allowed notifications and this device is subscribed and connected to the push
    service: a test that needs it asks for it, so it passes alone and in any order. In the suite the
    sign-up test above has done it by then (its own offer flow needs the permission undecided, so
    the grant stays in it), and this finds the permission granted and does nothing."""
    ctx, page = browser
    page.goto(BASE + "/")
    if ready(page) == "no-permission":
        allow_notifications(ctx)
        page.bring_to_front()
        enable_here(page)
    assert device_on(page)
    push_connection_live(ctx, BASE)


def test_a_fresh_sign_up_gets_the_offer_without_a_reload(owui, pw):
    # Open WebUI signs up (and in) on the client: it stores the token and navigates without
    # loading a page. The page script loaded signed out must notice and offer, once.
    ctx = chrome(pw)
    try:
        page = ctx.pages[0] if ctx.pages else ctx.new_page()
        page.goto(BASE + "/auth")
        assert ready(page) == "no-token"
        page.evaluate("() => { window.ocSameLoad = true }")
        page.get_by_role("button", name="Sign up", exact=True).click()
        page.locator("#name").fill("Fresh")
        page.locator("#email").fill(f"fresh-{uuid.uuid4().hex[:8]}@e2e.example.com")
        page.locator("input[type=password]").first.fill("e2e-pass-2")
        page.get_by_role("button", name="Create Account").click()
        page.locator("#oc-push-offer").wait_for(timeout=WAIT_MS)
        assert page.evaluate("() => window.ocSameLoad") is True, "the page was reloaded"
        assert page.evaluate("() => window.ocPushState") == "no-permission"
        assert page.locator("#oc-push-offer").count() == 1
    finally:
        ctx.close()


# A new browser's first subscription takes a few seconds, or half a minute: now and then Google refuses a browser it has just met
# (chrome://gcm-internals: DEVICE_REGISTRATION_ERROR), and Chrome waits 20 to 30 s before it asks again. That happens on an empty
# page too (2 of 90), so Chrome's own time is no pass or fail. What is ours: our part of the time (about 1 s), and that no
# request of ours stays open: with several left open Chrome held the subscription back for a minute.
OUR_PART_S, TAP_S = 10, 90
OPEN_AFTER_S = 2   # an answer on its way when subscribe is called is in by then; one nobody reads stays open
SUBSCRIBE_TIMES = """(() => { const f = PushManager.prototype.subscribe; window.ocE2eSubscribe = [];
    PushManager.prototype.subscribe = function (...a) { const t = {from: Date.now()}; window.ocE2eSubscribe.push(t);
        const p = f.apply(this, a); const done = () => { t.to = Date.now(); }; p.then(done, done); return p; }; })()"""
# From the moment the offer shows, this script's login checks wait for the test.
CHECKS_WAIT_FOR_OFFER = """(() => { const f = window.fetch; let go; const tapped = new Promise((ok) => { go = ok; });
    window.ocE2eGo = go; window.ocE2eWaiting = 0;
    window.fetch = function (input, init) {
        const url = new URL(input instanceof Request ? input.url : String(input), location.href).pathname;
        if (url !== '/api/v1/auths/' || !new Headers(init?.headers).has('x-oc-own') || !document.getElementById('oc-push-offer'))
            return f.call(this, input, init);
        window.ocE2eWaiting++;
        return tapped.then(() => f.call(this, input, init)); }; })()"""


# What the tap came to, read with the page's own login: its state, the offer, the address here, and whether the server has it.
TAP_CAME_TO = """async (key) => {
    const here = (await (await navigator.serviceWorker.getRegistration('/'))?.pushManager.getSubscription())?.endpoint;
    const settings = await fetch('/api/v1/users/user/settings').then((r) => r.json());
    const saved = JSON.parse(settings?.[key]?.subscriptions || '[]').map((x) => x.endpoint);
    return {on: !!here && saved.includes(here), state: window.ocPushState, here: !!here, saved: saved.length, waiting: window.ocE2eWaiting,
        permission: Notification.permission, offer: !!document.getElementById('oc-push-offer'), states: window.ocE2eStates}; }"""


def ours_open(before):
    """Requests of ours asked before that time (s) and still with no whole answer: the page script's, and those the service worker
    holds, except the ones it passes on for Open WebUI."""
    old = lambda pending: {r: line for r, line in pending.items() if float(line.split()[0]) < before}   # noqa: E731
    page = old(PENDING)
    mine = {r for r in page if "x-oc-own" in r.headers or urllib.parse.urlsplit(r.url).path == "/oc-push-state"}
    passed_on = collections.Counter((r.method, r.url) for r in page if r not in mine)
    held = []
    for r, line in old(SW_PENDING).items():
        if passed_on[(r.method, r.url)] > 0:
            passed_on[(r.method, r.url)] -= 1
        else:
            held.append("worker " + line)
    return ["page " + page[r] for r in mine] + held


def refused_by_google(ctx):
    """Chrome's own word on why a subscription took long, for the output."""
    tab = ctx.new_page()
    try:
        tab.goto("chrome://gcm-internals")
        return [line for line in tab.evaluate("() => document.body.innerText").split("\n") if "\twp:" in line and "SUCCESS" not in line]
    finally:
        tab.close()


def test_a_tap_on_the_offer_while_the_login_is_checked_again(owui, pw, push_service):
    """Signed up without a load: Open WebUI tells of the sign-in, and the login is checked once more just after the offer
    shows. A tap right then turns notifications on all the same."""
    ctx = chrome(pw)
    ctx.add_init_script(CHECKS_WAIT_FOR_OFFER)
    ctx.add_init_script(SUBSCRIBE_TIMES)
    try:
        page = ctx.pages[0] if ctx.pages else ctx.new_page()
        page.goto(BASE + "/auth")
        assert ready(page) == "no-token"
        allow_notifications(ctx)
        page.bring_to_front()
        page.get_by_role("button", name="Sign up", exact=True).click()
        page.locator("#name").fill("Quick")
        page.locator("#email").fill(f"quick-{uuid.uuid4().hex[:8]}@e2e.example.com")
        page.locator("input[type=password]").first.fill("e2e-pass-2")
        page.get_by_role("button", name="Create Account").click()
        page.locator("#oc-push-offer").wait_for(timeout=WAIT_MS)
        page.wait_for_function("() => window.ocE2eWaiting > 0", timeout=WAIT_MS)
        page.evaluate("""() => {
            let now = window.ocPushState;
            window.ocE2eStates = [now];
            Object.defineProperty(window, 'ocPushState', {get: () => now, set: (v) => { now = v; window.ocE2eStates.push(v); }});
            document.querySelector('#oc-push-offer button').click();
            window.ocE2eGo(); }""")
        tapped = time.time()
        end = tapped + TAP_S
        left_open = None
        while not (came_to := page.evaluate(TAP_CAME_TO, STATE_KEY))["on"]:
            if left_open is None and page.evaluate("() => window.ocE2eSubscribe.length > 0"):
                page.wait_for_timeout(OPEN_AFTER_S * 1000)
                left_open = ours_open(page.evaluate("() => window.ocE2eSubscribe[0].from") / 1000)
                assert not left_open, left_open
            assert time.time() < end, json.dumps(came_to)
            page.wait_for_timeout(500)
        on = time.time()
        times = page.evaluate("() => window.ocE2eSubscribe")
        chrome_took = sum(t["to"] - t["from"] for t in times) / 1000
        ours_took = on - tapped - chrome_took
        print(f"on after {on - tapped:.1f} s, of it Chrome {chrome_took:.1f} s and ours {ours_took:.1f} s", refused_by_google(ctx))
        page.wait_for_timeout(NOTHING_SENT_S * 1000)   # the states in between do not count, only what it comes to
        came_to = page.evaluate(TAP_CAME_TO, STATE_KEY)
        assert came_to["on"] and came_to["state"] in ("saved", "kept") and not came_to["offer"], json.dumps(came_to)
        assert left_open == [], "subscribe was over before anyone looked"
        assert ours_took < OUR_PART_S, (ours_took, chrome_took)
    finally:
        ctx.close()


def test_an_answer_the_worker_throws_away_is_not_left_open(owui, pw):
    """The same fault in the service worker. Of the answers it throws away, only an unread one with status 200 stays an open
    request (measured: a refused one, and one whose copy was read, end by themselves). Only its icon read can meet that: a 200
    that is no picture. Unread it stays open until the read's own limit (ICON_WAIT_MS), so it is looked at before that."""
    ctx = chrome(pw)
    not_a_picture = "/api/v1/auths/"
    try:
        page = sign_in(ctx, owui)
        page.goto(BASE + "/")
        page.locator("#chat-input").wait_for(timeout=WAIT_MS)
        controlled(page)
        ctx.route("**/manifest.json", lambda route: route.fulfill(json={"name": "Open WebUI", "icons": [{"src": not_a_picture}]}))
        asked_for = []
        ctx.on("request", lambda r: asked_for.append(r) if r.service_worker and r.url == BASE + not_a_picture else None)
        worker = next(w for w in reversed(ctx.service_workers) if "oc-sw" in w.url)
        assert worker.evaluate("async () => (await ownIcon()) ?? null") is None
        until(page, "the worker never asked for its icon", lambda: asked_for)
        page.wait_for_timeout(OPEN_AFTER_S * 1000)
        assert [r.url for r in asked_for if r in SW_PENDING] == []
    finally:
        ctx.close()


HOLD_SUBSCRIBE = """(() => { const f = PushManager.prototype.subscribe; window.ocE2eAsked = 0;
    const go = new Promise((ok) => { window.ocE2eGo = ok; });
    PushManager.prototype.subscribe = function (...a) { window.ocE2eAsked++; return go.then(() => f.apply(this, a)); }; })()"""


@pytest.mark.parametrize("way", ["offer", "bell"])
def test_turning_notifications_on_says_so_until_it_is_done(owui, pw, push_service, way):
    """Chrome can take a while: until then "Turning on…" stays, and a second tap asks for nothing more."""
    token, _ = plain_account()
    chat, _ = new_chat(token, "stub", "Chat Turning On")
    ctx = chrome(pw)
    page = sign_in(ctx, token)
    try:
        allow_notifications(ctx)
        page.bring_to_front()
        ctx.add_init_script(HOLD_SUBSCRIBE)
        page.goto(f"{BASE}/c/{chat}" if way == "bell" else BASE + "/")
        page.locator("#oc-push-offer").wait_for(timeout=WAIT_MS)
        if way == "bell":
            page.locator("#oc-push-offer").get_by_role("button", name="Dismiss").click()
            page.locator("#oc-push-bell").click()
        else:
            page.locator("#oc-push-offer").get_by_role("button", name="Enable notifications").click()
        page.wait_for_function("() => window.ocE2eAsked === 1", timeout=WAIT_MS)
        says = page.locator("#oc-push-notice" if way == "bell" else "#oc-push-offer")
        assert says.inner_text().strip() == "Turning on…"
        page.evaluate("(id) => document.querySelector(id).click()", "#oc-push-bell" if way == "bell" else "#oc-push-offer button")
        page.wait_for_timeout(NOTHING_SENT_S * 1000)
        assert says.is_visible() and page.evaluate("() => window.ocE2eAsked") == 1
        page.evaluate("() => window.ocE2eGo()")
        says.wait_for(state="detached", timeout=WAIT_MS)
        assert device_on(page) and page.evaluate("() => window.ocE2eAsked") == 1
    finally:
        ctx.close()


def test_enable_subscribe_notify_suppress_and_resubscribe(owui, browser, push_service):
    ctx, page = browser
    token = owui
    # 1. The permission is not decided; enabling subscribes. (The offer: test_a_fresh_sign_up_gets_the_offer.)
    page.goto(BASE + "/")
    assert ready(page) == "no-permission"
    if os.environ.get("E2E_SHOTS"):
        page.locator("#chat-input").wait_for(timeout=WAIT_MS)   # Open WebUI drawn around it
        page.screenshot(path=os.path.join(os.environ["E2E_SHOTS"], "web-push-offer.png"))
    allow_notifications(ctx)
    page.bring_to_front()
    enable_here(page)
    (sub,) = subscriptions(token, page)
    print("step 1 saved", fingerprint(sub["endpoint"]), time.strftime("%H:%M:%S"))   # for push_diagnostics
    assert sub["endpoint"].startswith("https://fcm.googleapis.com/"), sub["endpoint"][:40]
    assert sub["keys"]["p256dh"] and sub["device"]
    push_connection_live(ctx, BASE)

    # 2. A plain model's reply, while Open WebUI is in the background: Open WebUI's own chat.finished -> a notification.
    other = behind(ctx, page)
    a_chat, a_msg = new_chat(token, "stub", "Chat A")
    reply(token, "stub", a_chat, a_msg)
    (d,) = seen_for(page, a_chat)
    assert d["shown"] and d["payload"]["source"] == "api"
    assert d["payload"] == {"v": 2, "kind": "chat.finished", "source": "api", "chat_id": a_chat,
                            "message_id": a_msg, "title": "Chat A", "url": f"/c/{a_chat}", "fn": "web_push", "actions": ["reply", "mute"]}
    notes = page.evaluate(NOTES)   # the worker posts its decision once the notification is shown
    assert any(n["tag"] == f"chat-{a_chat}" and n["url"] == f"/c/{a_chat}" for n in notes), notes
    assert not any(s in json.dumps(notes) for s in SECRETS)
    page.evaluate(CLEAR)

    # 3. An OpenClaw reply in the chat on screen: Open WebUI's own event (source api) is skipped by
    #    the function, the Pipe's (source openclaw-pipe) is sent, and the worker drops it (on screen).
    b_chat, b_msg = new_chat(token, "openclaw_gateway.fake", "Chat B")
    page.goto(f"{BASE}/c/{b_chat}")
    assert device_on(page)
    page.bring_to_front()
    reply(token, "openclaw_gateway.fake", b_chat, b_msg)
    (d,) = seen_for(page, b_chat)
    assert d["payload"]["source"] == "openclaw-pipe" and d["shown"] is False, d
    assert not any(s in json.dumps(d) for s in SECRETS)
    # Another chat while Open WebUI is in front (chat B open): nothing either, as in a messaging app.
    # A later chat's decision arrives after B's two events.
    c_chat, c_msg = new_chat(token, "openclaw_gateway.fake", "Chat C")
    reply(token, "openclaw_gateway.fake", c_chat, c_msg)
    (d,) = seen_for(page, c_chat)
    assert d["payload"]["source"] == "openclaw-pipe" and d["shown"] is False, d
    assert [x["payload"]["source"] for x in page.evaluate("(c) => window.ocPushSeen.filter(d => d.payload.chat_id === c)", b_chat)] == ["openclaw-pipe"]
    assert page.evaluate(NOTES) == []
    # The same, with Open WebUI in the background: shown.
    other()
    e_chat, e_msg = new_chat(token, "openclaw_gateway.fake", "Chat E")
    reply(token, "openclaw_gateway.fake", e_chat, e_msg)
    (d,) = seen_for(page, e_chat)
    assert d["shown"] and d["payload"]["source"] == "openclaw-pipe"
    page.evaluate(CLEAR)

    # 4. Open WebUI's update path: every service worker unregistered, the page reloaded. The next load registers again; with
    #    a new endpoint, which replaces this device's entry.
    page.evaluate("async () => { for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister(); }")
    page.goto(BASE + "/")
    assert ready(page) == "saved"   # by itself: this account turned them on here (ELI-713)
    (sub2,) = subscriptions(token, page)
    print("step 4 saved", fingerprint(sub2["endpoint"]), time.strftime("%H:%M:%S"))
    assert sub2["endpoint"] != sub["endpoint"] and sub2["device"] == sub["device"]
    push_connection_live(ctx, BASE)
    other()
    d_chat, d_msg = new_chat(token, "stub", "Chat D")
    reply(token, "stub", d_chat, d_msg)
    (d,) = seen_for(page, d_chat)
    assert d["shown"]


def test_a_subscription_the_push_service_retired_is_replaced_on_the_next_load(owui, browser, subscribed, push_service):
    """A push service can retire a subscription the browser keeps (Chrome still lists it, no
    pushsubscriptionchange). The function then drops it and remembers its fingerprint in `gone`
    (GoneTests; the round trip with a real 410); the page's next load replaces it instead of saving
    the dead one again, and pushes come through. Here the function's record is written as it writes
    it, for the subscription this browser holds and still believes in."""
    ctx, page = browser
    token = owui
    page.bring_to_front()
    page.goto(BASE + "/")
    assert device_on(page)
    (old,) = subscriptions(token, page)
    v = state(token)
    put_state(token, {"gone": json.dumps([fingerprint(old["endpoint"])]), "subscriptions": json.dumps(
        [s for s in json.loads(v["subscriptions"]) if s["endpoint"] != old["endpoint"]])})
    page.goto(BASE + "/")
    assert ready(page) == "saved"   # by itself: this account turned them on here (ELI-713)
    (new,) = subscriptions(token, page)
    assert new["endpoint"] != old["endpoint"] and new["device"] == old["device"]
    assert page.evaluate(ENDPOINT) == new["endpoint"], "the page holds the new one"
    push_connection_live(ctx, BASE)
    behind(ctx, page)
    r_chat, r_msg = new_chat(token, "stub", "Chat Replaced")
    reply(token, "stub", r_chat, r_msg)
    (d,) = seen_for(page, r_chat)
    assert d["shown"]
    page.evaluate(CLEAR)
    page.bring_to_front()


ENDPOINT = "async () => (await (await navigator.serviceWorker.getRegistration('/'))?.pushManager.getSubscription())?.endpoint"


def history(token, chat_id):
    return api(f"/api/v1/chats/{chat_id}", token=token)["chat"]["history"]


def act(page, action, data, reply=None):
    """What a tap on the notification's action does: the service worker's own
    handler (`act`), asked through a message; returns its result."""
    return page.evaluate("""([action, data, reply]) => new Promise((ok) => {
        navigator.serviceWorker.addEventListener('message', function f(e) {
          if (e.data && e.data.type === 'oc-push-action') { navigator.serviceWorker.removeEventListener('message', f); ok(e.data.result); }
        });
        navigator.serviceWorker.controller.postMessage({type: 'oc-push-act', action, data, reply});
      })""", [action, data, reply])


def wait_done(token, chat_id, message_id):
    end = time.time() + WAIT_MS / 1000
    while time.time() < end:
        m = history(token, chat_id)["messages"].get(message_id) or {}
        if m.get("done") and m.get("content"):
            return m
        time.sleep(0.3)   # a poll of the saved state, never a wait for time
    raise AssertionError(f"{message_id} not done")


def owui_log(since):
    return subprocess.run(["docker", "logs", "--since", str(int(since) - 1), os.environ.get("E2E_NAME", "owui-webpush-e2e")],
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True).stdout


def owui_icon():
    """Open WebUI's app icon as the service worker shows it: the manifest's first picture, a data: URL."""
    icon = json.load(urllib.request.urlopen(BASE + "/manifest.json"))["icons"][0]["src"]
    res = urllib.request.urlopen(BASE + icon)
    return f"data:{res.headers.get_content_type()};base64," + base64.b64encode(res.read()).decode()


def test_preview_reply_mute_and_the_bell(owui, browser, push_service):
    ctx, page = browser
    token = owui
    page.goto(BASE + "/")
    assert device_on(page)
    other = behind(ctx, page)

    # B. Preview on: the start of the reply, as plain text, is the body.
    api("/api/v1/functions/id/web_push/valves/update",
        {**api("/api/v1/functions/id/web_push/valves", token=token), "PREVIEW_CHARS": 600}, token)
    try:
        p_chat, p_msg = new_chat(token, "stub", "Chat P")
        reply(token, "stub", p_chat, p_msg)
        (d,) = seen_for(page, p_chat)
        assert d["shown"] and d["payload"]["body"].startswith("STUB-SECRET-REPLY"), d
        assert d["payload"]["fn"] == "web_push"
        notes = page.evaluate(NOTES)
        assert any(n["tag"] == f"chat-{p_chat}" and n["body"].startswith("STUB-SECRET-REPLY") for n in notes), notes
        # The picture is Open WebUI's own icon, the badge the browser's.
        (note,) = [n for n in notes if n["tag"] == f"chat-{p_chat}"]
        assert note["icon"] == owui_icon(), note["icon"][:80]
        assert note["badge"] == "", note["badge"]
        page.evaluate(CLEAR)
    finally:
        api("/api/v1/functions/id/web_push/valves/update",
            {**api("/api/v1/functions/id/web_push/valves", token=token), "PREVIEW_CHARS": 0}, token)

    # C. Reply from the notification: a user message in the chat under its leaf, answered.
    data = {"chat_id": p_chat, "url": f"/c/{p_chat}", "fn": "web_push"}
    leaf = history(token, p_chat)["currentId"]
    assert act(page, "reply", data, "a reply from the shade") == "sent"
    h = history(token, p_chat)
    (u,) = [m for m in h["messages"].values() if m["role"] == "user" and m["content"] == "a reply from the shade"]
    assert u["parentId"] == leaf
    (a_id,) = u["childrenIds"]
    assert wait_done(token, p_chat, a_id)["content"].startswith("STUB-SECRET-REPLY")

    # C. Reply while the chat's run is going: in the chat at once, under the running reply, nothing stopped.
    s_chat, s_msg = new_chat(token, "slow", "Chat S")
    reply(token, "slow", s_chat, s_msg)
    assert not history(token, s_chat)["messages"][s_msg].get("done")
    assert act(page, "reply", {"chat_id": s_chat, "url": f"/c/{s_chat}", "fn": "web_push"}, "while it runs") == "sent"
    h = history(token, s_chat)
    (u,) = [m for m in h["messages"].values() if m["role"] == "user" and m["content"] == "while it runs"]
    assert u["parentId"] == s_msg and not h["messages"][s_msg].get("done")
    assert wait_done(token, s_chat, s_msg)["content"] == "SLOW-REPLY done"
    assert wait_done(token, s_chat, u["childrenIds"][0])["content"] == "SLOW-REPLY done"

    # C. A reply that cannot be sent (the chat's model is gone): the chat opens with the text in the box.
    f_chat, f_msg = new_chat(token, "stub", "Chat F")
    api(f"/api/v1/chats/{f_chat}", {"chat": {"models": ["no-such-model"]}}, token)
    # The worker sends this page to the chat, so its answer never comes back here: wait for the chat page.
    page.evaluate("(m) => navigator.serviceWorker.controller.postMessage(m)",
                  {"type": "oc-push-act", "action": "reply", "reply": "keep this text",
                   "data": {"chat_id": f_chat, "url": f"/c/{f_chat}", "fn": "web_push"}})
    page.wait_for_url(f"**/c/{f_chat}*", timeout=WAIT_MS)
    page.wait_for_function("() => window.ocPushReply && window.ocPushReply.text === 'keep this text'", timeout=WAIT_MS)
    assert "/c/" + f_chat in page.url and "oc-reply" not in page.url
    assert page.locator("#chat-input").inner_text().strip() == "keep this text"   # once
    assert "not sent" in page.locator("#oc-push-notice").inner_text()
    assert not [m for m in history(token, f_chat)["messages"].values() if m.get("content") == "keep this text"]

    # D. Mute 8 h from the notification: kept server-side beside the subscriptions; nothing is sent.
    before = state(token)["subscriptions"]
    assert act(page, "mute", data) == "muted"
    v = state(token)
    assert v["subscriptions"] == before
    until = json.loads(v["mutes"])[p_chat]
    assert 8 * 3600 - 60 < until - time.time() <= 8 * 3600
    m_msg = str(uuid.uuid4())
    t_mute = time.time()
    h = history(token, p_chat)
    leaf = h["currentId"]
    u_id = str(uuid.uuid4())
    api("/api/chat/completions", {"model": "stub", "chat_id": p_chat, "id": m_msg, "parent_id": leaf, "stream": True,
                                  "user_message": {"id": u_id, "parentId": leaf, "childrenIds": [], "role": "user",
                                                   "content": "muted?", "models": ["stub"]},
                                  "message_ids": [{"model_id": "stub", "message_id": m_msg, "modelIdx": 0}],
                                  "session_id": "e2e"}, token)
    wait_done(token, p_chat, m_msg)
    end = time.time() + WAIT_MS / 1000
    while f"chat is muted, nothing sent chat_id={p_chat}" not in owui_log(t_mute):
        assert time.time() < end, "the function never skipped the muted chat"
        time.sleep(0.3)
    assert not [x for x in page.evaluate("() => window.ocPushSeen") if x["payload"]["chat_id"] == p_chat and x["payload"]["message_id"] == m_msg]

    # D. The bell in the chat: shows the mute, changes it, survives Open WebUI redrawing its header.
    page.bring_to_front()
    page.goto(f"{BASE}/c/{p_chat}")
    bell = page.locator("#oc-push-bell")
    bell.wait_for(timeout=WAIT_MS)
    assert bell.get_attribute("title").startswith("Muted until")
    assert bell.evaluate("(b) => !!(b.compareDocumentPosition(document.getElementById('chat-context-menu-button')) & Node.DOCUMENT_POSITION_FOLLOWING) && b.closest('nav') !== null")
    assert bell.evaluate("(b) => b.className === document.getElementById('chat-context-menu-button').className")
    bell.click()
    page.get_by_role("menuitem", name="Unmute").click()
    page.wait_for_function("() => document.getElementById('oc-push-bell').title === 'Notifications on'", timeout=WAIT_MS)
    assert p_chat not in json.loads(state(token)["mutes"])
    bell.click()
    page.get_by_role("menuitem", name="Mute always").click()
    page.wait_for_function("() => document.getElementById('oc-push-bell').title === 'Muted'", timeout=WAIT_MS)
    assert json.loads(state(token)["mutes"])[p_chat] == 0
    if os.environ.get("E2E_SHOTS"):
        bell.click()
        page.screenshot(path=os.path.join(os.environ["E2E_SHOTS"], "web-push-bell.png"))
        page.keyboard.press("Escape")
    # Open WebUI redraws the header for another chat: the bell follows, for that chat.
    page.goto(f"{BASE}/c/{s_chat}")
    page.wait_for_function(f"() => document.getElementById('oc-push-bell')?.dataset.chat === {json.dumps(s_chat)}", timeout=WAIT_MS)
    assert page.locator("#oc-push-bell").get_attribute("title") == "Notifications on"
    # Right to left: the menu opens inside the window, under the bell.
    page.evaluate("() => document.documentElement.setAttribute('dir', 'rtl')")
    page.locator("#oc-push-bell").click()
    box = page.locator("#oc-push-mute-menu").bounding_box()
    assert box["x"] >= 0 and box["x"] + box["width"] <= page.viewport_size["width"], box
    page.keyboard.press("Escape")
    assert page.locator("#oc-push-mute-menu").count() == 0
    page.evaluate("() => document.documentElement.removeAttribute('dir')")
    put_state(token, {"mutes": "{}"})
    other()


def muted_log(since, text):
    end = time.time() + WAIT_MS / 1000
    while text not in owui_log(since):
        assert time.time() < end, f"the function never logged {text!r}"
        time.sleep(0.3)   # a poll of the container's log, never a wait for time


def test_one_notification_per_chat_and_the_folder_mute(owui, browser, push_service):
    ctx, page = browser
    token = owui
    page.goto(BASE + "/")
    assert device_on(page)
    other = behind(ctx, page)
    page.evaluate(CLEAR)

    # A. Two replies in one chat leave one notification (the tag is the chat's).
    o_chat, o_msg = new_chat(token, "stub", "Chat O")
    reply(token, "stub", o_chat, o_msg)
    seen_for(page, o_chat)
    o2 = str(uuid.uuid4())
    leaf = history(token, o_chat)["currentId"]
    api("/api/chat/completions", {"model": "stub", "chat_id": o_chat, "id": o2, "parent_id": leaf, "stream": True,
                                  "user_message": {"id": str(uuid.uuid4()), "parentId": leaf, "childrenIds": [], "role": "user",
                                                   "content": "again", "models": ["stub"]},
                                  "message_ids": [{"model_id": "stub", "message_id": o2, "modelIdx": 0}], "session_id": "e2e"}, token)
    assert all(d["shown"] for d in seen_for(page, o_chat, 2))
    assert [n["tag"] for n in page.evaluate(NOTES) if n["tag"] == f"chat-{o_chat}"] == [f"chat-{o_chat}"]
    page.evaluate(CLEAR)

    # B. Folder mute. A chat in folder Child, which is inside folder Parent.
    # Names of their own: Open WebUI refuses a second folder of the same name, as on a stack this test ran on before.
    p_name, c_name = "Parent " + uuid.uuid4().hex[:4], "Child " + uuid.uuid4().hex[:4]
    parent = make_folder(token, p_name)["id"]
    child = make_folder(token, c_name, parent)["id"]
    q_chat, _ = new_chat(token, "stub", "Chat Q")
    api(f"/api/v1/chats/{q_chat}/folder", {"folder_id": child}, token)
    before = state(token)["subscriptions"]

    def answer_and_check(muted_by):
        t = time.time()
        msg = str(uuid.uuid4())
        leaf = history(token, q_chat)["currentId"]
        api("/api/chat/completions", {"model": "stub", "chat_id": q_chat, "id": msg, "parent_id": leaf, "stream": True,
                                      "user_message": {"id": str(uuid.uuid4()), "parentId": leaf, "childrenIds": [], "role": "user",
                                                       "content": "folder?", "models": ["stub"]},
                                      "message_ids": [{"model_id": "stub", "message_id": msg, "modelIdx": 0}], "session_id": "e2e"}, token)
        if muted_by:
            wait_done(token, q_chat, msg)
            muted_log(t, f"folder {muted_by[:8]} is muted, nothing sent chat_id={q_chat}")
            assert not [x for x in page.evaluate("() => window.ocPushSeen") if x["payload"].get("message_id") == msg]
        else:
            page.wait_for_function("(m) => window.ocPushSeen.some(d => d.payload.message_id === m && d.shown)", arg=msg, timeout=WAIT_MS)

    # The bell's menu mutes the chat's own folder; the bell says so.
    page.bring_to_front()
    page.goto(f"{BASE}/c/{q_chat}")
    bell = page.locator("#oc-push-bell")
    bell.wait_for(timeout=WAIT_MS)
    bell.click()
    page.get_by_role("menuitem", name="Mute folder always").click()
    page.wait_for_function("(t) => document.getElementById('oc-push-bell').title === t", arg=f"Muted (folder {c_name})", timeout=WAIT_MS)
    v = state(token)
    assert json.loads(v["folder_mutes"]) == {child: 0} and v["subscriptions"] == before
    other()
    answer_and_check(child)

    # A mute of the folder above covers it; the menu offers to unmute that folder.
    put_state(token, {"folder_mutes": json.dumps({parent: 0})})
    answer_and_check(parent)
    page.bring_to_front()
    page.goto(f"{BASE}/c/{q_chat}")
    page.wait_for_function("(t) => document.getElementById('oc-push-bell')?.title === t", arg=f"Muted (folder {p_name})", timeout=WAIT_MS)
    bell.click()
    assert f"(by {p_name})" in page.locator("#oc-push-mute-menu").inner_text()
    if os.environ.get("E2E_SHOTS"):
        page.screenshot(path=os.path.join(os.environ["E2E_SHOTS"], "web-push-folder-mute.png"))
    page.get_by_role("menuitem", name=f"Unmute folder {p_name}").click()
    page.wait_for_function("() => document.getElementById('oc-push-bell').title === 'Notifications on'", timeout=WAIT_MS)
    assert json.loads(state(token)["folder_mutes"]) == {}
    other()
    answer_and_check(None)


def read(page, chat_id):
    """The page script says it closed `chat_id`'s notifications; returns the tags still showing, read
    at once (Chrome on Linux closes notifications by itself after a while, so only an immediate read
    tells what the page closed)."""
    page.wait_for_function("(c) => window.ocPushRead === c", arg=chat_id, timeout=WAIT_MS)
    return sorted(n["tag"] for n in page.evaluate(NOTES))


def test_opening_a_chat_clears_its_notifications(owui, browser, push_service, subscribed):
    ctx, page = browser
    token = owui
    page.goto(BASE + "/")
    assert device_on(page)
    other = behind(ctx, page)
    page.evaluate(CLEAR)
    # Chrome closes a shown notification by itself after about 25 s (measured here: 25.3 s), and a push
    # takes seconds to arrive: the three replies are all sent first, so the three show together and the
    # first is not gone by the time the last shows.
    chats = {}
    for name in ("X", "Y", "Z"):
        chat, msg = new_chat(token, "stub", "Chat " + name)
        reply(token, "stub", chat, msg)
        chats[name] = chat
    for chat in chats.values():
        (d,) = seen_for(page, chat)
        assert d["shown"]
    tag = {k: f"chat-{v}" for k, v in chats.items()}
    assert sorted(n["tag"] for n in page.evaluate(NOTES)) == sorted(tag.values())
    # Opened by any route, not only the notification: a page load ...
    page.bring_to_front()
    page.goto(f"{BASE}/c/{chats['X']}")
    assert read(page, chats["X"]) == sorted([tag["Y"], tag["Z"]])
    # ... or Open WebUI's own navigation to another chat (SvelteKit's pushState); closed even when
    # Cache Storage refuses (the page script marks its closes there first, oc-sw.js swipe = read).
    page.evaluate("() => { window.ocOpen = CacheStorage.prototype.open; CacheStorage.prototype.open = () => Promise.reject(new Error('no storage')); }")
    page.evaluate("(c) => history.pushState({}, '', '/c/' + c)", chats["Y"])
    try:
        assert read(page, chats["Y"]) == [tag["Z"]]
    finally:
        page.evaluate("() => { CacheStorage.prototype.open = window.ocOpen; }")
    # Hidden, a chat on the page is not read; shown again on it, it is. Chrome under Xvfb does not
    # reliably hide a page (another tab, a minimized window), so the page's visibility is set here:
    # what the page script reads (visibilityState) and the event it listens to.
    vis = """(v) => { Object.defineProperty(document, 'visibilityState', {configurable: true, get: () => v});
                      document.dispatchEvent(new Event('visibilitychange')); }"""
    page.evaluate(vis, "hidden")
    page.evaluate("(c) => history.replaceState({}, '', '/c/' + c)", chats["Z"])
    assert page.evaluate("() => window.ocPushRead") == chats["Y"]
    page.evaluate(vis, "visible")
    assert read(page, chats["Z"]) == []
    page.evaluate("() => delete document.visibilityState")
    other()


def unread(token, chat_id):
    """The sidebar's blue dot (Open WebUI 0.13): the chat changed after it was last read."""
    (c,) = [c for c in api("/api/v1/chats/?page=1", token=token) if c["id"] == chat_id]
    return c.get("last_read_at") is None or c["updated_at"] > c["last_read_at"]


@pytest.mark.xfail(strict=True, reason='ELI-713: Mark as read still needs the login token Open WebUI 0.14.2 took out of the page; a further PR')
def test_mark_as_read_from_the_notification(owui, browser, push_service):
    ctx, page = browser
    token = owui
    page.goto(BASE + "/")
    assert device_on(page)
    api("/api/v1/functions/id/web_push/valves/update",
        {**api("/api/v1/functions/id/web_push/valves", token=token), "NOTIFICATION_ACTIONS": "reply,read"}, token)
    try:
        other = behind(ctx, page)
        r_chat, r_msg = new_chat(token, "stub", "Chat R")
        reply(token, "stub", r_chat, r_msg)
        (d,) = seen_for(page, r_chat)
        assert d["shown"] and d["payload"]["actions"] == ["reply", "read"]
        wait_done(token, r_chat, r_msg)
        # Unread, as a reply that came while you were away (here it may share the chat's creation second).
        api(f"/api/v1/chats/{r_chat}/unread", {}, token)
        assert unread(token, r_chat)
        # Mark as read: the dot goes, through Open WebUI's own read event, without opening the chat.
        data = {"chat_id": r_chat, "url": f"/c/{r_chat}", "fn": "web_push"}
        assert act(page, "read", data) == "read"
        assert not unread(token, r_chat)
        assert "/c/" not in page.url
        # Signed out (no session cookie): not marked, the chat opens instead, which reads it.
        api(f"/api/v1/chats/{r_chat}/unread", {}, token)
        assert unread(token, r_chat)
        cookies = ctx.cookies(BASE)
        ctx.clear_cookies(name="token")
        try:
            page.evaluate("(m) => navigator.serviceWorker.controller.postMessage(m)",
                          {"type": "oc-push-act", "action": "read", "data": data})
            page.wait_for_url(f"**/c/{r_chat}", timeout=WAIT_MS)
        finally:
            ctx.add_cookies([c for c in cookies if c["name"] == "token"])
        other()
    finally:
        api("/api/v1/functions/id/web_push/valves/update",
            {**api("/api/v1/functions/id/web_push/valves", token=token), "NOTIFICATION_ACTIONS": "reply,mute"}, token)


def tap(page, action, data, reply=None):
    """A tap on the notification (or one of its buttons), as the service worker handles it; returns at once."""
    page.evaluate("(m) => navigator.serviceWorker.controller.postMessage(m)",
                  {"type": "oc-push-act", "action": action, "data": data, "reply": reply})


def test_a_tap_opens_the_chat_without_a_reload(owui, browser):
    """An open Open WebUI window goes to the chat in the app (no document load): timeOrigin is the page's identity."""
    ctx, page = browser
    token = owui
    a_chat, _ = new_chat(token, "stub", "Chat TA")
    b_chat, _ = new_chat(token, "stub", "Chat TB")
    page.goto(f"{BASE}/c/{b_chat}")
    assert device_on(page)
    page.locator("#chat-input").wait_for(timeout=WAIT_MS)
    origin = page.evaluate("() => performance.timeOrigin")
    # On chat B, the notification for chat A.
    tap(page, "", {"chat_id": a_chat, "url": f"/c/{a_chat}"})
    page.wait_for_function("(c) => location.pathname === '/c/' + c", arg=a_chat, timeout=WAIT_MS)
    page.locator("#chat-input").wait_for(timeout=WAIT_MS)
    assert page.evaluate("() => performance.timeOrigin") == origin, "the page was loaded again"
    assert page.evaluate("() => window.ocPushOpened") == a_chat
    # The same chat's notification: nothing to do.
    tap(page, "", {"chat_id": a_chat, "url": f"/c/{a_chat}"})
    page.wait_for_function("() => window.ocPushOpenedSame === true", timeout=WAIT_MS)
    assert page.evaluate("() => performance.timeOrigin") == origin
    # Reply that cannot be sent: the chat opens in the app, the text in the message box.
    f_chat, _ = new_chat(token, "stub", "Chat TF")
    api(f"/api/v1/chats/{f_chat}", {"chat": {"models": ["no-such-model"]}}, token)
    # A guard, not a fail-first: chat F has a draft of its own in this tab (Open WebUI 0.13 keeps one
    # per chat in sessionStorage and puts it back while it loads the chat); the reply must stay.
    page.evaluate("(c) => sessionStorage.setItem('chat-input-' + c, JSON.stringify({prompt: 'an older draft'}))", f_chat)
    # Chat F arrives (and its draft goes back in) just after the reply is in the box.
    page.evaluate("""([c, ms]) => { const f = window.fetch; window.fetch = async (u, o) => {
        if (String(u).endsWith('/api/v1/chats/' + c)) await new Promise((ok) => setTimeout(ok, ms));
        return f(u, o); }; }""", [f_chat, CHAT_LOAD_DELAY_MS])
    tap(page, "reply", {"chat_id": f_chat, "url": f"/c/{f_chat}", "fn": "web_push"}, "kept, not reloaded")
    page.wait_for_function("() => window.ocPushReply && window.ocPushReply.text === 'kept, not reloaded'", timeout=WAIT_MS)
    assert "/c/" + f_chat in page.url and "oc-reply" not in page.url
    page.wait_for_timeout(DRAFT_RESTORE_WAIT_MS)
    assert page.locator("#chat-input").inner_text().strip() == "kept, not reloaded", \
        "chat F's own draft replaced the reply, or it went in twice"
    assert page.evaluate("(c) => caches.open('oc-push-drafts').then(d => d.match('/oc-push/draft/' + c)).then(r => !r)", f_chat), \
        "the cached reply was kept after it was put in the box"
    assert page.evaluate("() => performance.timeOrigin") == origin, "the page was loaded again"


def side_chat(token, parent, question):
    """An Open WebUI 0.13 side chat (/btw) as its panel saves one: a chat of its own naming the parent, plus a
    tab for it in the user's saved view of the parent. The tab is 0.13.5's: a chat tab naming its parent (Tabs/tabs.ts;
    0.13.5 rewrites an older "side" tab so when it reads the view, which oc-push.js and the function also take)."""
    u, msg = str(uuid.uuid4()), str(uuid.uuid4())
    msgs = {u: {"id": u, "role": "user", "content": question, "parentId": None, "childrenIds": [msg]},
            msg: {"id": msg, "role": "assistant", "content": "", "parentId": u, "childrenIds": [], "model": "stub"}}
    side = api("/api/v1/chats/new", {"chat": {"title": "Side SQ", "models": ["stub"], "originalChatId": parent,
                                              "branchPointMessageId": None, "history": {"messages": msgs, "currentId": msg},
                                              "messages": list(msgs.values())}}, token)["id"]
    tab = str(uuid.uuid4())
    api(f"/api/v1/chats/{parent}/view", {"state": {"schemaVersion": 1, "selectedTerminalId": None, "panels": {
        "tabs": [{"id": "main-chat", "kind": "chat", "label": "Chat"},
                 {"id": tab, "kind": "chat", "label": question, "chatId": side, "chatNumber": 1, "parentChatId": parent}],
        "activeId": tab, "history": ["main-chat"], "groups": [{"id": "default", "tabIds": ["main-chat", tab], "activeId": tab}],
        "activeGroupId": "default", "layout": {"type": "group", "groupId": "default"}}}}, token)
    return side, msg


def test_a_side_chats_notification_opens_its_parent_with_the_side_chat_in_the_panel(owui, browser, subscribed, push_service):
    """A reply in a side chat: the tap opens the parent chat, its panel showing the side chat, not the side
    chat as a chat of its own. Mute, read and reply still act on the side chat."""
    ctx, page = browser
    token = owui
    parent, _ = new_chat(token, "stub", "Chat SP")
    side, msg = side_chat(token, parent, "a side question SQ")   # its own text, not its title: the sidebar lists that
    page.goto(BASE + "/")
    assert device_on(page)
    behind(ctx, page)
    page.evaluate(CLEAR)
    reply(token, "stub", side, msg)
    [seen] = seen_for(page, side)
    assert (seen["payload"]["url"], seen["payload"]["chat_id"]) == (f"/c/{parent}?oc-side={side}", side)
    assert [n["url"] for n in page.evaluate(NOTES) if n["tag"] == f"chat-{side}"] == [f"/c/{parent}?oc-side={side}"]
    tap(page, "", {"chat_id": side, "url": seen["payload"]["url"]})
    page.wait_for_function("(c) => location.pathname === '/c/' + c", arg=parent, timeout=WAIT_MS)
    # On a phone (under 768 px) Open WebUI's panel is a sheet, closed on each load: the page script opens
    # it on the side chat's tab (no press of the navbar's Tabs button here). The sheet shows the side chat's
    # answer (its question counts as context there), not the parent's empty one.
    sheet = page.get_by_role("dialog")
    sheet.get_by_role("tab", name="Side SQ", selected=True).wait_for(timeout=WAIT_MS)
    sheet.get_by_text(SECRETS[0]).first.wait_for(timeout=WAIT_MS)
    shot(page, "side-chat-tap")
    # A reply that could not be sent waits in the side chat's own box: that one opens the side chat.
    assert act(page, "reply", {"chat_id": side, "url": f"/c/{parent}", "fn": "web_push"}, "") == "compose"
    page.wait_for_function("(c) => location.pathname === '/c/' + c", arg=side, timeout=WAIT_MS)


def test_a_side_chats_tap_with_the_parent_already_open_shows_the_side_chat(owui, browser, subscribed):
    """The parent is on screen with its sheet closed (on a phone the sheet lists only the side tabs, the main
    chat being the page itself): the tap opens the sheet on the side chat's tab, with no load."""
    ctx, page = browser
    token = owui
    parent, _ = new_chat(token, "stub", "Chat SO")
    side, _ = side_chat(token, parent, "an open side question SO")
    page.goto(BASE + f"/c/{parent}")
    assert device_on(page)
    page.locator("#chat-input").wait_for(timeout=WAIT_MS)
    assert page.get_by_role("dialog").count() == 0, "the sheet starts closed"
    origin = page.evaluate("() => performance.timeOrigin")
    tap(page, "", {"chat_id": side, "url": f"/c/{parent}?oc-side={side}"})
    page.get_by_role("dialog").get_by_role("tab", name="Side SQ", selected=True).wait_for(timeout=WAIT_MS)
    assert page.evaluate("() => performance.timeOrigin") == origin, "the page was loaded again"


def test_the_page_script_finds_open_webuis_tabs_button_and_tab_by_structure(owui, browser, subscribed):
    """The DOM contract of oc-push.js pendingSide, pinned against the real Open WebUI: its Tabs button is
    found without its (translated) label, and a side chat's tab has the id `chat-panel-<tab id>`."""
    ctx, page = browser
    token = owui
    parent, _ = new_chat(token, "stub", "Chat SC")
    side, _ = side_chat(token, parent, "a contract side question SC")
    page.goto(BASE + f"/c/{parent}")
    assert device_on(page)
    page.locator("#chat-input").wait_for(timeout=WAIT_MS)
    selector = re.search(r'TABS_BUTTON = "([^"]+)"', open(os.path.join(ROOT, "web", "oc-push.js")).read()).group(1)
    found = page.evaluate("(s) => [...document.querySelectorAll(s)].map((b) => b.getAttribute('aria-label'))", selector)
    assert found == ["Tabs"], found
    view = api(f"/api/v1/chats/{parent}/view", None, token, method="GET")
    # The side chat's tab: a side tab (0.13.0) or, as 0.13.5 saves it, a chat tab naming the parent.
    tab = next(t for t in view["state"]["panels"]["tabs"]
               if t.get("chatId") == side and (t["kind"] == "side" or t.get("parentChatId") == parent))
    page.locator(selector).click()
    page.locator(f"[id='chat-panel-{tab['id']}']").wait_for(timeout=WAIT_MS)


def test_an_unsent_reply_opened_by_a_full_load_is_put_in_the_box_once(owui, pw):
    """No Open WebUI window open: the service worker opens the chat in a new one (a full load), with the reply
    that could not be sent waiting in its drafts cache and ?oc-reply=unsent. SvelteKit puts the URL it loaded back
    after the page script took the query off, and a second run put the same text in the box again (TEXTTEXT).
    Set up as the worker leaves it when the send fails (act(), the reply branch)."""
    token = owui
    chat, _ = new_chat(token, "stub", "Chat Once")
    ctx = chrome(pw)
    try:
        sign_in(ctx, token)
        page = ctx.pages[0] if ctx.pages else ctx.new_page()
        page.goto(BASE + "/")
        controlled(page)
        page.evaluate("""([c, text]) => caches.open('oc-push-drafts').then((d) =>
            d.put('/oc-push/draft/' + c, new Response(JSON.stringify({text, at: Date.now()}))))""", [chat, "only once"])
        page.goto(f"{BASE}/c/{chat}?oc-reply=unsent")
        page.wait_for_function("() => !!window.ocPushReply", timeout=WAIT_MS)
        page.wait_for_timeout(DRAFT_RESTORE_WAIT_MS)   # Open WebUI has loaded the chat and handled its own draft
        assert page.locator("#chat-input").inner_text().strip() == "only once"
        assert "not sent" in page.locator("#oc-push-notice").inner_text()
        assert "oc-reply" not in page.url
    finally:
        ctx.close()


# Open WebUI 0.13's "Open Sidebar" buttons: the chat navbar's on a phone-sized window
# (#sidebar-toggle-button, only on a chat), the sidebar rail's on a wide one (#sidebar-open-button).
OPEN_SIDEBAR = "[...document.querySelectorAll('button[aria-label^=\"Open Sidebar\"]')].filter((b) => b.checkVisibility())"


def sidebar_link(page, chat_id):
    """A chat's entry in the sidebar, the sidebar opened. Whether the sidebar starts open is Open
    WebUI's own saved state (localStorage.sidebar), which earlier tests leave either way: waits for
    the entry or a closed sidebar, then opens it with the button this layout shows. The sidebar's entry: Open WebUI
    0.13.5's home page lists the recent chats too, with links of its own."""
    page.locator("#chat-input").wait_for(timeout=WAIT_MS)   # Open WebUI drawn
    link = page.locator(f'#sidebar a[href="/c/{chat_id}"]')
    page.wait_for_function(f"""(c) => document.querySelector(`#sidebar a[href="/c/${{c}}"]`)?.checkVisibility()
        || {OPEN_SIDEBAR}.length > 0""", arg=chat_id, timeout=WAIT_MS)
    if not link.is_visible():
        page.locator('button[aria-label^="Open Sidebar"]').filter(visible=True).first.click()
    return link


def chat_menu(page, chat_id):
    """Open WebUI's own chat menu (⋯) for a chat in the sidebar; returns the menu."""
    item = sidebar_link(page, chat_id)
    item.wait_for(timeout=WAIT_MS)
    # The chat's ⋯ (in the DOM, shown on hover), pressed as a pointer does.
    item.evaluate("""(a) => { let box = a, b = null;
        while (box && !(b = box.querySelector('button[aria-haspopup]'))) box = box.parentElement;
        for (const t of ['pointerdown', 'pointerup']) b.dispatchEvent(new PointerEvent(t, {bubbles: true}));
        b.click(); }""")
    menu = page.locator("[role=menu]")
    menu.wait_for(timeout=WAIT_MS)
    return menu


@pytest.mark.xfail(strict=True, reason='ELI-713: our menu item still needs the login token Open WebUI 0.14.2 took out of the page; a further PR')
def test_mark_as_read_from_the_chat_menu(owui, browser):
    """The DOM contract with Open WebUI 0.13.0's chat menu: an upgrade that moves it fails here."""
    ctx, page = browser
    token = owui
    m_chat, m_msg = new_chat(token, "stub", "Chat M")
    reply(token, "stub", m_chat, m_msg)
    wait_done(token, m_chat, m_msg)
    api(f"/api/v1/chats/{m_chat}/unread", {}, token)
    assert unread(token, m_chat)
    page.bring_to_front()
    page.set_viewport_size({"width": 1280, "height": 844})   # the sidebar open beside the chat
    page.goto(BASE + "/")
    assert device_on(page)
    menu = chat_menu(page, m_chat)
    own = menu.locator("button[role=menuitem]")
    item = menu.get_by_role("menuitem", name="Mark as read")
    item.wait_for(timeout=WAIT_MS)
    # Beside Open WebUI's own "Mark as unread", styled as its items.
    assert item.evaluate("(b) => b.previousElementSibling.querySelector('path').getAttribute('d').startsWith('M8 12L11 15L16 10')")
    assert item.evaluate("(b) => b.className === b.previousElementSibling.className")
    if os.environ.get("E2E_SHOTS"):
        page.screenshot(path=os.path.join(os.environ["E2E_SHOTS"], "web-push-menu-mark-read.png"))
    item.click()
    end = time.time() + WAIT_MS / 1000
    while unread(token, m_chat):
        assert time.time() < end, "the chat was not marked read"
        time.sleep(0.3)   # a poll of the chat list, never a wait for time
    assert page.locator("[role=menu]").count() == 0, "the menu stayed open"
    assert f"/c/{m_chat}" not in page.url, "the chat was opened"
    assert own.count() == 0

    # Fail safe: a menu without Open WebUI 0.13's structure gets nothing, and one console line.
    logs = []
    page.on("console", lambda m: logs.append(m.text))
    # A chat item whose ⋯ opens a menu Open WebUI 0.13 would not draw (twice: still one line).
    page.evaluate("""(c) => { const item = document.createElement('div'); item.id = 'fake-item';
        item.innerHTML = `<div id="sidebar-chat-item"><a href="/c/${c}">x</a></div><button aria-haspopup="true">⋯</button>`;
        document.body.appendChild(item);
        for (const id of ['not-owui', 'not-owui-2']) {
          item.querySelector('button').dispatchEvent(new PointerEvent('pointerdown', {bubbles: true}));
          const m = document.createElement('div'); m.setAttribute('role', 'menu'); m.id = id;
          m.innerHTML = '<button role="menuitem">Something</button>'; document.body.appendChild(m);
        } }""", m_chat)
    page.wait_for_function("() => document.querySelectorAll('#not-owui, #not-owui-2').length === 2", timeout=WAIT_MS)
    page.wait_for_function("() => window.ocPushMenuContract === 'missing'", timeout=WAIT_MS)
    assert page.locator("#not-owui [role=menuitem], #not-owui-2 [role=menuitem]").count() == 2
    assert len([l for l in logs if "chat menu" in l]) == 1, logs
    # Open WebUI's structure and icon, but the label is not where the script looks: nothing either.
    page.evaluate("""(icon) => { window.ocPushMenuContract = 'ok'; const b = document.querySelector('#fake-item button');
        b.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true}));
        const m = document.createElement('div'); m.setAttribute('role', 'menu'); m.id = 'bad-label';
        m.innerHTML = `<div class="app-dropdown-menu"><button role="menuitem"><svg><path d="${icon} Z"></path></svg>`
          + `<span>Mark as unread</span><div></div></button></div>`;
        document.body.appendChild(m); }""", "M8 12L11 15L16 10")
    page.wait_for_function("() => document.querySelector('#bad-label')?.dataset.ocPush === 'seen'", timeout=WAIT_MS)
    page.wait_for_timeout(MENU_DRAWN_WAIT_MS)
    assert page.locator("#bad-label [role=menuitem]").count() == 1, "an item was added to a menu with an unknown label"
    assert page.evaluate("() => window.ocPushMenuContract") == "missing"
    assert len([l for l in logs if "chat menu" in l]) == 1, logs
    page.evaluate("() => document.querySelectorAll('#not-owui, #not-owui-2, #bad-label, #fake-item').forEach(e => e.remove())")
    page.set_viewport_size({"width": 390, "height": 844})


def native_menu(page, trigger_js, arg):
    """Open one of Open WebUI's own ⋯ menus, pressed as a pointer does; returns the menu."""
    # Every menu before it is closed (ours close Open WebUI's when they act).
    page.wait_for_function("() => !document.querySelector('[role=menu]')", timeout=WAIT_MS)
    # On screen first, as a person sees what they press (a stack used before has more folders than the sidebar shows).
    page.evaluate("""([find, arg]) => { const b = (new Function('arg', 'return ' + find))(arg);
        b.scrollIntoView({block: 'center'});
        for (const t of ['pointerdown', 'pointerup']) b.dispatchEvent(new PointerEvent(t, {bubbles: true}));
        b.click(); }""", [trigger_js, arg])
    menu = page.locator("[role=menu]").first
    menu.wait_for(timeout=WAIT_MS)
    return menu


def shot(page, name):
    """A still for the PR (E2E_SHOTS=<dir>), taken before the check so an old build gives its own."""
    if os.environ.get("E2E_SHOTS"):
        page.wait_for_timeout(MENU_DRAWN_WAIT_MS)
        page.screenshot(path=os.path.join(os.environ["E2E_SHOTS"], name + ".png"))


def close_menus(page):
    """Escape, sent where Open WebUI's menus listen (focus is not in a menu opened by dispatched events),
    then a press outside, as a user closes one, while a menu is still open."""
    page.wait_for_function("""() => { if (!document.querySelector('[role=menu]')) return true;
        document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));
        for (const t of ['pointerdown', 'pointerup']) document.body.dispatchEvent(new PointerEvent(t, {bubbles: true}));
        return false; }""", timeout=WAIT_MS, polling=MENU_DRAWN_WAIT_MS)


FOLDER_ROW_TRIGGER = "document.getElementById('folder-' + arg + '-button').querySelector('button[aria-haspopup]')"
CHAT_TRIGGER = """(() => { let box = document.querySelector('#sidebar a[href="/c/' + arg + '"]'), b = null;
    while (box && !(b = box.querySelector('button[aria-haspopup]'))) box = box.parentElement; return b; })()"""
ITEMS = "(m) => [...m.querySelectorAll('.app-dropdown-menu > button[role=menuitem]')].map(b => b.textContent.trim())"
# Open WebUI 0.13.5's own folder menu, as the stack's admin sees it (FolderMenu.svelte), and with ours after its
# "Mark all as read".
FOLDER_MENU = ["New Chat", "New Note", "Create Folder", "Edit", "Share", "Export", "Mark all as read", "Delete"]
FOLDER_MENU_WITH_MUTE = FOLDER_MENU[:FOLDER_MENU.index("Mark all as read") + 1] + ["Mute folder"] \
    + FOLDER_MENU[FOLDER_MENU.index("Mark all as read") + 1:]


NO_SUBSCRIPTIONS = "[]"   # the function's default for the subscriptions valve
# A device of the user's that gets pushes, for a test that needs one to exist and sends it nothing.
TAP_DEVICE = {"endpoint": "https://push.invalid/e2e-phone-tap", "keys": {"p256dh": "", "auth": ""},
              "device": "e2e-phone-tap", "ua": "e2e", "at": 0}


@pytest.mark.xfail(strict=True, reason='ELI-713: our menu item still needs the login token Open WebUI 0.14.2 took out of the page; a further PR')
def test_a_real_tap_on_a_folders_menu_is_seen_on_a_phone(owui, pw):
    """A phone and a real touch: the tap on a folder's ⋯ in the sidebar lands on the folder's link
    (Open WebUI makes it a menu trigger too, aria-haspopup), not on the ⋯ button, and the same folder
    menu opens. The page script must know it is that folder's menu, or "Mute folder" never comes.
    A mouse lands on the button, and the other tests press the button itself."""
    token = owui
    folder = make_folder(token, "Tap " + uuid.uuid4().hex[:4])["id"]
    chat, _ = new_chat(token, "stub", "Chat Tap")
    api(f"/api/v1/chats/{chat}/folder", {"folder_id": folder}, token)
    # Mute is offered only to a user with a device that gets pushes (oc-push.js hasDevices). This
    # test's own, not one an earlier test left: nothing replies while it runs, so nothing is sent to it.
    before = state(token)
    saved = before.get("subscriptions") or NO_SUBSCRIPTIONS   # a user who never saved any has none set
    put_state(token, {"subscriptions": json.dumps(json.loads(saved) + [TAP_DEVICE])})
    ctx = pw.chromium.launch_persistent_context(
        profiles.new_profile(), executable_path=CHROME, headless=False, args=["--no-sandbox"],
        viewport={"width": 390, "height": 844}, has_touch=True, is_mobile=True)
    sign_in(ctx, token)
    try:
        page = ctx.pages[0] if ctx.pages else ctx.new_page()
        page.goto(BASE + "/")
        page.locator("#chat-input").wait_for(timeout=WAIT_MS)
        page.get_by_role("button", name="Open Sidebar").first.click()
        row = page.locator(f"#folder-{folder}-button")
        page.wait_for_function(f"""() => document.getElementById('folder-{folder}-button')
            || [...document.querySelectorAll('button')].some((b) => b.innerText.trim() === 'Folders')""", timeout=WAIT_MS)
        if not row.count():
            page.get_by_role("button", name="Folders", exact=True).first.click()
        row.wait_for(timeout=WAIT_MS)
        page.evaluate("""() => addEventListener('pointerdown', (e) => { window.ocTapTarget = e.target.closest('a')
            ? 'link' : e.target.closest('button') ? 'button' : e.target.tagName; }, true)""")
        # The Folders section slides open (a Svelte transition, a CSS animation): a tap while it runs
        # lands on the folder's link and the ⋯ never takes the click (measured). Tap once it is done.
        page.wait_for_function("""(id) => { for (let e = document.getElementById(id); e; e = e.parentElement)
            if (e.getAnimations().length) return false; return true; }""", arg=f"folder-{folder}-button", timeout=WAIT_MS)
        row.locator("button[aria-haspopup]").first.tap(force=True)   # where the ⋯ is drawn
        menu = page.locator("[role=menu]").first
        menu.wait_for(timeout=WAIT_MS)
        page.wait_for_function("() => window.ocPushFolderMenuContract === 'ok'", timeout=WAIT_MS)
        assert menu.evaluate("(m) => m.dataset.ocPush") == "seen"
        # The contract is known at once; the items come once the user's folders are read (a request).
        menu.locator("[data-oc-push-item=mute]").wait_for(timeout=WAIT_MS)
        assert menu.evaluate(ITEMS) == FOLDER_MENU_WITH_MUTE
    finally:
        ctx.close()
        put_state(token, {"subscriptions": saved})


@pytest.mark.xfail(strict=True, reason='ELI-713: our menu item still needs the login token Open WebUI 0.14.2 took out of the page; a further PR')
def test_mute_from_open_webuis_own_menus(owui, browser):
    """G: Mute in a chat's ⋯ and a folder's ⋯ (sidebar and folder page), with the DOM contract;
    H3: a folder's name is isolated in the menu's sentences."""
    ctx, page = browser
    token = owui
    page.bring_to_front()
    page.set_viewport_size({"width": 1280, "height": 844})
    name = "מסמכים חשובים של הבית והמשפחה " + uuid.uuid4().hex[:4]   # long, right to left
    folder = make_folder(token, name)["id"]
    g_chat, _ = new_chat(token, "stub", "Chat G")
    api(f"/api/v1/chats/{g_chat}/folder", {"folder_id": folder}, token)
    page.goto(BASE + "/")
    assert device_on(page)
    page.locator("#chat-input").wait_for(timeout=WAIT_MS)
    if page.locator("#sidebar-open-button").is_visible():
        page.locator("#sidebar-open-button").click()
    row = page.locator(f"#folder-{folder}-button")
    if not row.is_visible():
        page.get_by_text("Folders", exact=True).first.click()
    row.wait_for(timeout=WAIT_MS)
    try:
        # The folder's ⋯ in the sidebar: "Mute folder" right after "Mark all as read", native items untouched.
        menu = native_menu(page, FOLDER_ROW_TRIGGER, folder)
        shot(page, "web-push-g-folder-menu")
        item = menu.get_by_role("menuitem", name="Mute folder")
        item.wait_for(timeout=WAIT_MS)
        items = menu.evaluate(ITEMS)
        assert items.index("Mute folder") == items.index("Mark all as read") + 1, items
        assert items == FOLDER_MENU_WITH_MUTE, items
        assert item.evaluate("(b) => b.className === b.previousElementSibling.className")
        # Open WebUI redraws the menu while it is open: ours comes back.
        menu.evaluate("(m) => m.querySelectorAll('[data-oc-push-item]').forEach(e => e.remove())")
        menu.get_by_role("menuitem", name="Mute folder").wait_for(timeout=WAIT_MS)
        menu.get_by_role("menuitem", name="Mute folder").click()
        mm = page.locator("#oc-push-mute-menu")
        mm.wait_for(timeout=WAIT_MS)
        # Ours closes Open WebUI's menu, as its own items do, and the focus is on the first choice.
        page.wait_for_function("() => !document.querySelector('[role=menu]:not(#oc-push-mute-menu)')", timeout=WAIT_MS)
        page.wait_for_timeout(MENU_DRAWN_WAIT_MS)
        assert page.evaluate("() => document.activeElement === document.querySelector('#oc-push-mute-menu [role=menuitem]')")
        # H3: the folder's name is isolated in the sentence.
        assert mm.locator("bdi").first.inner_text() == name
        shot(page, "web-push-g-folder-mute-menu")
        mm.get_by_role("menuitem", name="Mute folder always").click()
        page.wait_for_function(f"() => window.ocPushMuted?.id === {json.dumps(folder)}", timeout=WAIT_MS)
        assert json.loads(state(token)["folder_mutes"]) == {folder: 0}
        # Muted: the item says so the next time.
        menu = native_menu(page, FOLDER_ROW_TRIGGER, folder)
        menu.get_by_role("menuitem", name="Muted").wait_for(timeout=WAIT_MS)
        close_menus(page)

        # The folder's own page: its ⋯ gets the item too.
        page.locator(f'a[href="/folders/{folder}"]').click()
        page.wait_for_function(f"() => location.pathname === '/folders/{folder}'", timeout=WAIT_MS)   # in the app, no load
        page_trigger = ("[...document.querySelectorAll('button[aria-haspopup]')].find(b => !b.closest('#sidebar') "
                        "&& !b.closest('#message-input-container') && b.getAttribute('aria-label') === 'Folder options')")
        page.wait_for_function(f"() => !!({page_trigger})", timeout=WAIT_MS)
        menu = native_menu(page, page_trigger, None)
        menu.get_by_role("menuitem", name="Muted").wait_for(timeout=WAIT_MS)
        close_menus(page)

        # The chat's ⋯ in the sidebar: "Mute notifications" after Mark as read; it opens the mute menu with the folder.
        page.goto(BASE + "/")
        page.locator("#chat-input").wait_for(timeout=WAIT_MS)
        if not page.locator(f'#sidebar a[href="/c/{g_chat}"]').is_visible():
            row.locator("button[aria-expanded]").first.click()
        page.locator(f'#sidebar a[href="/c/{g_chat}"]').wait_for(timeout=WAIT_MS)
        menu = native_menu(page, CHAT_TRIGGER, g_chat)
        shot(page, "web-push-g-chat-menu")
        item = menu.locator("[data-oc-push-item=mute]")
        item.wait_for(timeout=WAIT_MS)
        # The items are drawn at once; the chat's folder is found in the folders' chat lists meanwhile (a chat not read on this
        # device is never read for it), and they are drawn again saying the chat's folder is muted.
        page.wait_for_function("""() => (document.querySelector('[role=menu] [data-oc-push-item=mute]')?.innerText || '')
                                       .trim().startsWith('Muted')""", timeout=WAIT_MS)
        items = menu.evaluate(ITEMS)
        assert items.index("Mark as read") == items.index("Mark as unread") + 1, items
        assert items[items.index("Mark as read") + 1] == item.inner_text().strip(), items
        assert item.inner_text().strip().startswith("Muted"), "the chat is in a muted folder"
        item.click()
        mm.wait_for(timeout=WAIT_MS)
        page.wait_for_function("() => !document.querySelector('[role=menu]:not(#oc-push-mute-menu)')", timeout=WAIT_MS)
        assert "This chat" in mm.inner_text() and mm.locator("bdi").count() >= 1
        mm.get_by_role("menuitem", name="Mute for 1 hour").click()
        page.wait_for_function(f"() => window.ocPushMuted?.id === {json.dumps(g_chat)}", timeout=WAIT_MS)
        assert abs(json.loads(state(token)["mutes"])[g_chat] - (time.time() + 3600)) < 60
        # Moved to another folder (ELI-628: the menu finds the folder from the folders' chat lists, not a read of the whole chat).
        second = make_folder(token, "Second " + uuid.uuid4().hex[:4])
        api(f"/api/v1/chats/{g_chat}/folder", {"folder_id": second["id"]}, token)
        page.wait_for_timeout(MENU_DRAWN_WAIT_MS)
        if not page.locator(f'#sidebar a[href="/c/{g_chat}"]').count():   # the sidebar redrew it into the new folder
            page.locator(f'#folder-{second["id"]}-button button[aria-expanded]').first.click()
            page.locator(f'#sidebar a[href="/c/{g_chat}"]').wait_for(timeout=WAIT_MS)
        page.evaluate("() => { delete window.ocPushFolderOf; }")
        menu = native_menu(page, CHAT_TRIGGER, g_chat)
        # The menu finds the chat's folder as it is now, in the folders' chat lists (a chat not read here is not read for it), and
        # draws its items again with it: the old folder is not named. (The bell, which has the folder known from when the chat
        # opened, checks a folder mute against the chat's folder when it is chosen: its own test.)
        page.wait_for_function(f"() => window.ocPushFolderOf?.folder === {json.dumps(second['id'])}", timeout=WAIT_MS)
        menu.locator("[data-oc-push-item=mute]").click()
        mm.wait_for(timeout=WAIT_MS)
        assert second["name"] in mm.inner_text() and name not in mm.inner_text(), mm.inner_text()
        close_menus(page)

        # Fail safe: a folder ⋯ whose menu is not Open WebUI 0.13's gets nothing, one console line.
        logs = []
        page.on("console", lambda m: logs.append(m.text))
        page.evaluate("""() => { const row = document.createElement('div'); row.id = 'folder-fake-button';
            row.innerHTML = '<button aria-haspopup="true">⋯</button>'; document.body.appendChild(row);
            for (const id of ['bad-folder', 'bad-folder-2']) {
              row.querySelector('button').dispatchEvent(new PointerEvent('pointerdown', {bubbles: true}));
              const m = document.createElement('div'); m.setAttribute('role', 'menu'); m.id = id;
              m.innerHTML = '<button role="menuitem">Something</button>'; document.body.appendChild(m);
            } }""")
        page.wait_for_function("() => window.ocPushFolderMenuContract === 'missing'", timeout=WAIT_MS)
        page.wait_for_timeout(MENU_DRAWN_WAIT_MS)
        assert page.locator("#bad-folder [role=menuitem], #bad-folder-2 [role=menuitem]").count() == 2
        assert len([l for l in logs if "folder menu" in l]) == 1, logs
        page.evaluate("() => document.querySelectorAll('#bad-folder, #bad-folder-2, #folder-fake-button').forEach(e => e.remove())")
    finally:
        put_state(token, {"mutes": "{}", "folder_mutes": "{}"})
        page.set_viewport_size({"width": 390, "height": 844})

def test_the_mute_menu_on_top_with_a_gutter_and_the_day(owui, browser, subscribed):
    """H2: an Open WebUI toast over the bell's menu does not take its taps; H4: on a phone the menu keeps
    a gutter at both edges; H5: a mute that ends on another day says which day."""
    ctx, page = browser
    token = owui
    page.bring_to_front()
    page.set_viewport_size({"width": 1280, "height": 844})
    g_chat, _ = new_chat(token, "stub", "Chat H")
    # A long folder name makes the menu's items long (on a phone the menu was flush with the left edge then).
    long_folder = make_folder(token, "תיקייה עם שם ארוך מאוד של פרויקט הבית " + uuid.uuid4().hex[:4])["id"]
    api(f"/api/v1/chats/{g_chat}/folder", {"folder_id": long_folder}, token)
    mm = page.locator("#oc-push-mute-menu")
    broken = []   # all three are checked, so a run names each one that breaks
    try:
        # H2: a toast of Open WebUI over the menu does not take its taps (the menu is in the top layer).
        page.goto(f"{BASE}/c/{g_chat}")
        bell = page.locator("#oc-push-bell")
        bell.wait_for(timeout=WAIT_MS)
        bell.evaluate("(b) => b.click()")
        mm.wait_for(timeout=WAIT_MS)
        # Added after the menu, so only the top layer keeps the menu above it.
        page.evaluate("""() => { const t = document.createElement('div'); t.id = 'fake-toast';
            t.style.cssText = 'position:fixed;inset:0 0 auto 0;height:60vh;z-index:2147483647;background:#f008';
            document.body.appendChild(t); }""")
        shot(page, "web-push-h2-toast")
        if not mm.evaluate("""(m) => { const i = m.querySelector('[role=menuitem]'); const r = i.getBoundingClientRect();
            return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === i; }"""):
            broken.append("H2: the toast covers the menu")
        close_menus(page)
        page.evaluate("() => document.getElementById('fake-toast').remove()")
        # Escape closes it, and the next press on the bell opens it again.
        bell.click()
        mm.wait_for(timeout=WAIT_MS)
        page.keyboard.press("Escape")
        mm.wait_for(state="detached", timeout=WAIT_MS)
        bell.click()
        try:
            mm.wait_for(timeout=MENU_DRAWN_WAIT_MS * 4)
            close_menus(page)
        except Exception:  # noqa: BLE001 - listed below
            broken.append("Escape: the next bell press did not open the menu")

        # H5: a mute that ends on another day says which day.
        later = int(time.time()) + 2 * 86400
        put_state(token, {"mutes": json.dumps({g_chat: later}), "folder_mutes": "{}"})
        page.goto(f"{BASE}/c/{g_chat}")
        page.wait_for_function("() => (document.getElementById('oc-push-bell')?.title || '').startsWith('Muted until')", timeout=WAIT_MS)
        day = page.evaluate("(t) => new Date(t * 1000).toLocaleString([], {weekday: 'short'})", later)
        title = page.locator("#oc-push-bell").get_attribute("title")
        if day not in title:
            broken.append(f"H5: no day ({day}) in {title!r}")

        # H4: on a phone the menu keeps a gutter at both edges.
        page.set_viewport_size({"width": 390, "height": 844})
        page.goto(f"{BASE}/c/{g_chat}")
        bell.wait_for(timeout=WAIT_MS)
        bell.click()
        box = mm.bounding_box()
        shot(page, "web-push-h4-h5-phone")
        if not (box["x"] >= 8 and box["x"] + box["width"] <= 390 - 8):
            broken.append(f"H4: no gutter, menu at {box}")
        close_menus(page)
        # A short window (a phone on its side): the menu stays inside it and scrolls.
        page.set_viewport_size({"width": 390, "height": 260})
        bell.click()
        box = mm.bounding_box()
        if not (box["y"] >= 8 and box["y"] + box["height"] <= 260 - 8):
            broken.append(f"short window: menu out of it, at {box}")
        close_menus(page)
        assert not broken, broken
    finally:
        put_state(token, {"mutes": "{}", "folder_mutes": "{}"})
        page.set_viewport_size({"width": 390, "height": 844})


OFFLINE_CACHES = "() => caches.keys()"


# The message box takes what is typed: the chat's open read is answered, and the box is not locked (oc-push.js locks it on a build
# whose chat view it does not know, "Updating…", while the chat on screen is its kept copy). Keys pressed into a locked box are lost.
BOX_TAKES_TEXT = """() => { const b = document.getElementById('chat-input'), c = location.pathname.match(/^[/]c[/]([^/]+)/)?.[1];
    return !!b && !b.closest('form')?.inert && (!c || window.ocPushKept?.reading[c] === 0); }"""


def warm(page, chat):
    """The chat opened online under the service worker, so its reads and files are kept; its box takes text."""
    page.goto(f"{BASE}/c/{chat}")
    controlled(page)
    page.reload()   # the first load ran before the worker controlled the page
    page.locator("#chat-input").wait_for(timeout=WAIT_MS)
    settled(page, """(c) => caches.keys().then(async (ks) => {
        for (const k of ks.filter((k) => k.startsWith('oc-api-')))
            if (await (await caches.open(k)).match(location.origin + '/api/v1/chats/' + c)) return true;
        return false; })""", chat)
    page.wait_for_function(BOX_TAKES_TEXT, timeout=WAIT_MS)


@pytest.mark.xfail(strict=True, reason="ELI-653: with the cookie sign-in, a load without a network ends on Open WebUI's sign-in page")
def test_offline_open_shows_the_chat_read_last(owui, browser):
    """ELI-352 phase 1: with no network, a reload opens the app and the chat read last, read-only."""
    ctx, page = browser
    token = owui
    page.bring_to_front()
    o_chat, o_msg = new_chat(token, "stub", "Chat Offline")
    reply(token, "stub", o_chat, o_msg)
    wait_done(token, o_chat, o_msg)
    text = [m for m in api(f"/api/v1/chats/{o_chat}", token=token)["chat"]["history"]["messages"].values()
            if m["role"] == "assistant"][0]["content"][:40]
    warm(page, o_chat)
    ctx.set_offline(True)
    try:
        page.reload(timeout=WAIT_MS)
        page.locator("#chat-input").wait_for(timeout=WAIT_MS)
        page.get_by_text(text.strip().splitlines()[0][:30], exact=False).first.wait_for(timeout=WAIT_MS)
        if os.environ.get("E2E_SHOTS"):
            page.screenshot(path=os.path.join(os.environ["E2E_SHOTS"], "web-push-offline-chat.png"))
    finally:
        ctx.set_offline(False)


def test_offline_keeps_no_redirect_and_drops_an_old_builds_files(owui, browser):
    """A redirect (an expired Cloudflare Access session) is never kept as the app's page; a new page
    (a new Open WebUI build) drops the hashed files of the old one."""
    ctx, page = browser
    token = owui
    page.bring_to_front()
    r_chat, _ = new_chat(token, "stub", "Chat Redirect")
    warm(page, r_chat)
    kept = "() => caches.open('oc-shell-v1').then((c) => c.match('/')).then((r) => r ? r.text() : '')"
    page_before = page.evaluate(kept)
    assert "/_app/immutable/" in page_before
    # Access's answer to an expired session: a redirect to its login page.
    login = "<html><body>Cloudflare Access login</body></html>"
    ctx.route("**/access-login", lambda r: r.fulfill(status=200, content_type="text/html", body=login))
    to_login = lambda r: r.fulfill(status=302, headers={"location": f"{BASE}/access-login"})
    # Access answers every request of an expired session so, /api/version too.
    ctx.route(f"**/c/{r_chat}", to_login)
    ctx.route("**/api/version", to_login)
    try:
        page.goto(f"{BASE}/c/{r_chat}")
        page.wait_for_url("**/access-login", timeout=WAIT_MS)
        page.wait_for_timeout(MENU_DRAWN_WAIT_MS)
        assert "Access login" not in page.evaluate(kept)
    finally:
        ctx.unroute(f"**/c/{r_chat}"); ctx.unroute("**/api/version"); ctx.unroute("**/access-login")
    # An old build's file and the page it came with; the next page load drops it.
    page.goto(f"{BASE}/c/{r_chat}")
    page.locator("#chat-input").wait_for(timeout=WAIT_MS)
    page.evaluate("""() => caches.open('oc-shell-v1').then(async (c) => {
        await c.put('/_app/immutable/old-build.js', new Response('// old'));
        await c.put('/_oc/page-files', new Response('/_app/immutable/old-build.js')); })""")
    page.reload()
    page.locator("#chat-input").wait_for(timeout=WAIT_MS)
    settled(page, """() => caches.open('oc-shell-v1').then((c) => c.match('/_app/immutable/old-build.js'))
        .then((r) => !r)""")


# --- ELI-352 PR 2: the error page after a network change, a newer Open WebUI, the
# offline pill, another user on the same browser, the kill switch.

APP_FILE = "**/_app/immutable/nodes/0.*"
CUT_ATTEMPTS = 2   # the service worker asks a read cut on its way once more (oc-sw.js again())   # Open WebUI's root layout: without it the app cannot start
ERROR_PAGE = "() => !!document.querySelector('body > .error > .status')"
RELOADED_FLAG = "() => sessionStorage.getItem('ocReloadedAfterError')"
# The kept copy of that file (offline open on) would hide a network failure: the test drops it.
DROP_APP_FILE = """() => caches.open('oc-shell-v1').then(async (c) => {
    for (const k of await c.keys()) if (k.url.includes('/nodes/0.')) await c.delete(k); })"""
SHELL_VERSION = "() => caches.open('oc-shell-v1').then((c) => c.match('/_oc/version')).then((r) => r ? r.text() : null)"
# Offline open's caches (oc-sw.js SHELL, API_PREFIX); the push side's own (oc-push-*: an unsent
# reply, the notifications it closed) are not offline open's and stay.
NO_OFFLINE_CACHES = "() => caches.keys().then((ks) => !ks.some((k) => k.startsWith('oc-shell-') || k.startsWith('oc-api-')))"


def offline_on():
    """The stack's Worker serves oc-sw.js with offline open on (E2E_OFFLINE, default 1)."""
    with urllib.request.urlopen(BASE + "/oc-sw.js", timeout=30) as r:
        return 'OFFLINE_SETTING = "1"' in r.read().decode()


needs_offline = pytest.mark.skipif("not offline_on()", reason="offline open is off on this stack (E2E_OFFLINE=0)")
needs_offline_off = pytest.mark.skipif("offline_on()", reason="offline open is on on this stack (E2E_OFFLINE=1)")


def chats_on():
    """The stack's Worker serves oc-sw.js with kept chats on (E2E_CHAT_CACHE, default 1; with offline open)."""
    with urllib.request.urlopen(BASE + "/oc-sw.js", timeout=30) as r:
        sw = r.read().decode()
    return 'OFFLINE_SETTING = "1"' in sw and 'CHAT_CACHE_SETTING = "1"' in sw


needs_chats = pytest.mark.skipif("not chats_on()", reason="kept chats are off on this stack (E2E_CHAT_CACHE=0)")


def opened(page, chat):
    """The chat opened under the service worker (both modes)."""
    page.goto(f"{BASE}/c/{chat}")
    controlled(page)
    page.reload()
    page.locator("#chat-input").wait_for(timeout=WAIT_MS)


def page_loads(page):
    """The page's loads from here on (each navigation request of its main frame)."""
    loads = []
    def seen(r):
        if r.is_navigation_request() and r.frame == page.main_frame:
            loads.append(r.url)
    page.on("request", seen)
    return loads, lambda: page.remove_listener("request", seen)


def test_the_error_page_after_a_network_change_reloads_once_into_the_chat(owui, browser):
    """A network change while the app loads fails one of Open WebUI's files and SvelteKit shows
    "500 Internal Error" for good. The page script reloads once, the server being reachable, and
    the chat opens; a load that gets to the app clears the guard."""
    ctx, page = browser
    page.bring_to_front()
    chat, _ = new_chat(owui, "stub", "Chat Network Change")
    opened(page, chat)
    failed = []
    loads, stop = page_loads(page)
    def fail_once(route):
        # Every request for the file while the first load runs fails: the page's own (its preload and its import, which
        # Chrome may send apart), the service worker's and the one retry it makes. The next load's go through.
        if len(loads) > 1:
            return route.continue_()
        failed.append(bool(route.request.service_worker))
        route.abort("internetdisconnected")   # what ERR_NETWORK_CHANGED does to the import
    page.evaluate(DROP_APP_FILE)
    ctx.route(APP_FILE, fail_once)
    try:
        page.reload()
        page.locator("#chat-input").wait_for(timeout=WAIT_MS)
        assert failed, "Open WebUI's file never failed"
        assert len(loads) == 2, loads   # the load that failed, the one reload
        page.wait_for_function(f"() => ({RELOADED_FLAG})() === null", timeout=WAIT_MS)
    finally:
        ctx.unroute(APP_FILE, fail_once)
        stop()


CHAT_LIST_PATH = "/api/v1/chats/"
FIRST_PAGE = ["1"]
SHORT_LIST = "limit"


def chat_list_read(url):
    """The sidebar's read of the chat list's first page (chatList.ts). Open WebUI 0.13.5 adds its view's query
    after the page, and its home page reads a short list of its own (limit=5): not that one."""
    u = urllib.parse.urlsplit(url)
    q = urllib.parse.parse_qs(u.query)
    return u.path == CHAT_LIST_PATH and q.get("page") == FIRST_PAGE and SHORT_LIST not in q


BOOT_READS = ("**/api/v1/users/user/settings", chat_list_read, "**/api/v1/chats/pinned")
PINNED_PATH = "/api/v1/chats/pinned"
KEPT_APP = "oc-shell-v1"   # oc-sw.js SHELL
NO_API_CACHES = "() => caches.keys().then((ks) => Promise.all(ks.filter((k) => k.startsWith('oc-api-')).map((k) => caches.delete(k))))"


@needs_offline
@pytest.mark.xfail(strict=True, reason="ELI-713: the worker's second try of a cut start read still needs the login token Open WebUI 0.14.2 took out of the page; a further PR")
def test_a_network_change_during_the_first_load_still_opens_the_chat(owui, browser):
    """A change of network fails every request on its way (ERR_NETWORK_CHANGED). On a load with
    nothing kept yet, Open WebUI's own reads failing leave it half drawn for good (no chat, no
    error page): the service worker asks a failed read once more, and the chat opens."""
    ctx, page = browser
    page.bring_to_front()
    chat, _ = new_chat(owui, "stub", "Chat Changed Network")
    opened(page, chat)
    page.evaluate(NO_API_CACHES)   # nothing kept: as on the first load the worker handles
    failed = []
    def fail_once(route):
        if route.request.url in failed:
            return route.fallback()
        failed.append(route.request.url)
        route.abort("connectionreset")   # a request cut on its way, as a network change does
    for r in BOOT_READS:
        ctx.route(r, fail_once)
    try:
        page.reload()
        page.locator("#chat-input").wait_for(timeout=WAIT_MS)
        page.get_by_text("Chat Changed Network").first.wait_for(timeout=WAIT_MS)   # the chat list too
        assert len(failed) == len(BOOT_READS), failed
    finally:
        for r in BOOT_READS:
            ctx.unroute(r, fail_once)


@needs_offline_off
def test_start_reads_cut_by_a_network_change_still_open_the_chat(owui, pw):
    """Offline open off (the worker answers nothing): Open WebUI's start reads cut once on their
    way (a change of network) are asked once more by the page script, and the chat and the chat
    list open. Its own browser: nothing kept from other tests."""
    chat, _ = new_chat(owui, "stub", "Chat Start Cut")
    ctx = chrome(pw)
    sign_in(ctx, owui)
    try:
        page = ctx.pages[0] if ctx.pages else ctx.new_page()
        page.goto(f"{BASE}/c/{chat}")
        page.locator("#chat-input").wait_for(timeout=WAIT_MS)
        cut = []
        def cut_once(route):
            if route.request.method != "GET" or route.request.url in cut:
                return route.fallback()
            cut.append(route.request.url)
            route.abort("connectionreset")   # a request cut on its way, as a network change does
        for r in BOOT_READS:
            ctx.route(r, cut_once)
        try:
            page.reload()
            page.locator("#chat-input").wait_for(timeout=WAIT_MS)
            sidebar_link(page, chat).wait_for(timeout=WAIT_MS)   # the chat list's entry
            assert len(cut) == len(BOOT_READS), cut
        finally:
            for r in BOOT_READS:
                ctx.unroute(r, cut_once)
    finally:
        ctx.close()


# Counts the calls of fetch for a path made from the outside (Open WebUI's) and their ends. The
# page script and Open WebUI each wrap window.fetch: whoever reads it gets the top wrapper at that
# time, and a call counts only when it goes to the top one, not from one wrapper to the next.
OUTER_FETCH = """(path) => {
    const seen = window.__ocOuter = {calls: 0, ends: 0, sent: 0};
    const layers = [window.fetch];
    const view = (k) => function (input, init) {
        const p = layers[k].call(this, input, init);
        if (new URL(input instanceof Request ? input.url : String(input), location.href).pathname !== path) return p;
        if (k === 0) seen.sent++;   // the browser's own fetch: a request the page sends
        if (k !== layers.length - 1) return p;
        seen.calls++;
        return p.finally(() => { seen.ends++; });
    };
    Object.defineProperty(window, 'fetch', {configurable: true, get: () => view(layers.length - 1),
                                            set: (f) => { layers.push(f); }});
}"""


HOLD_INSTALL = "oc-e2e-hold-install"   # e2e/sw_inflight.js: a worker installing waits while this cache exists
FIRST_VERSION_ID = "0"   # Chrome's id for a fresh profile's first version of the worker (CDP)
HELPER_PATH = "/manifest.json"   # any page of the site
INSTALL_GO = """() => navigator.serviceWorker.getRegistration('/').then((r) =>
    r && r.installing && r.installing.postMessage({type: 'oc-e2e-install-go'}))"""


def test_a_page_reloaded_before_its_worker_activated_comes_under_it(owui, pw):
    """A page reloaded while its worker installs (Open WebUI's app failing on a fresh device's first
    load, and the page script reloading it, ELI-352): the reload leaves before the worker is active,
    and its page comes after the worker claimed the pages open. No claim reaches it: only its next
    navigation is controlled, and controlled() must get there (the old helper waited for a claim
    that never comes). The order is made here: the worker's install waits (e2e/sw_inflight.js) until
    the reload is on its way, and the reload waits until the worker is active."""
    chat, _ = new_chat(owui, "stub", "Chat Reloaded While Installing")
    ctx = chrome(pw)
    sign_in(ctx, owui)
    ctx.add_init_script(f"caches.open({json.dumps(HOLD_INSTALL)})")
    reload, status = [], {}
    page = ctx.pages[0] if ctx.pages else ctx.new_page()
    def reload_of_the_page(route):
        if not route.request.is_navigation_request() or route.request.service_worker is not None or reload:
            return route.fallback()
        reload.append(route)   # let go from the test, not in this handler
    tab = ctx.new_page()   # Chrome's account of the worker (CDP), beside the page
    helper = ctx.new_page()   # a page of the site that is not reloading
    cdp = ctx.new_cdp_session(tab)
    cdp.on("ServiceWorker.workerVersionUpdated", lambda ev: status.update(
        {v["versionId"]: v["status"] for v in ev["versions"]}))
    cdp.send("ServiceWorker.enable")
    def until(state, past=()):
        # Waits for state, and fails at once when the worker is already in a status past it (the
        # state can no longer come), with what was seen.
        end = time.time() + WAIT_MS / 1000
        while time.time() < end and not state() and status.get(FIRST_VERSION_ID) not in past:
            tab.wait_for_timeout(STATE_POLL_S * 1000)   # routes and CDP events arrive while Playwright waits
        assert state(), (reload, status)
    try:
        page.goto(f"{BASE}/c/{chat}")
        # Installed or later here: the install was not held, and nothing below is.
        until(lambda: status.get(FIRST_VERSION_ID) == "installing", past=("installed", "activating", "activated", "redundant"))
        ctx.route(f"**/c/{chat}", reload_of_the_page)
        page.evaluate("() => { setTimeout(() => location.reload()); }")   # after this evaluate returns
        until(lambda: reload, past=("installed", "activating", "activated", "redundant"))
        # The go comes from another page of the site: the page itself is between two documents now
        # (Playwright would wait for the held one), and only the go lets that one come.
        helper.goto(BASE + HELPER_PATH)
        helper.evaluate(INSTALL_GO)
        until(lambda: status.get(FIRST_VERSION_ID) == "activated", past=("redundant",))   # it claimed the page still open
        reload.pop().fallback()
        page.locator("#chat-input").wait_for(timeout=WAIT_MS)
        assert not page.evaluate("() => !!navigator.serviceWorker.controller")   # the case: not claimed
        controlled(page)
    finally:
        # A failure lets go of what it holds: the install, and the reload.
        if helper.url.startswith(BASE):
            helper.evaluate(INSTALL_GO)
        for r in reload:
            r.fallback()
        ctx.close()


@needs_offline
@pytest.mark.xfail(strict=True, reason="ELI-713: the worker's second try of a cut start read still needs the login token Open WebUI 0.14.2 took out of the page; a further PR")
def test_a_start_read_the_worker_gave_up_on_is_not_asked_again_by_the_page(owui, pw):
    """Offline open on: the worker already asks a cut start read once more (oc-sw.js again()). A
    read that fails both times is final: the page script does not ask it again (two more
    attempts through the worker)."""
    chat, _ = new_chat(owui, "stub", "Chat Start Cut Twice")
    ctx = chrome(pw)
    sign_in(ctx, owui)
    ctx.add_init_script(f"({OUTER_FETCH})({json.dumps(PINNED_PATH)})")
    try:
        page = ctx.pages[0] if ctx.pages else ctx.new_page()
        page.goto(f"{BASE}/c/{chat}")
        page.locator("#chat-input").wait_for(timeout=WAIT_MS)
        controlled(page)
        page.reload()   # a load the worker answers: the app is kept
        page.locator("#chat-input").wait_for(timeout=WAIT_MS)
        settled(page, f"() => caches.has({json.dumps(KEPT_APP)})")
        page.evaluate(NO_API_CACHES)   # no kept answer to fall back on: the failure reaches the page
        attempts = []
        def cut_always(route):
            if route.request.method != "GET":
                return route.fallback()
            attempts.append(bool(route.request.service_worker))
            route.abort("connectionreset")
        ctx.route("**" + PINNED_PATH, cut_always)
        try:
            page.reload()
            page.locator("#chat-input").wait_for(timeout=WAIT_MS)   # (the pinned list failing for good, no chat list)
            # Every call Open WebUI made has its answer (it may ask the list more than once).
            page.wait_for_function("() => window.__ocOuter.ends >= 1 && window.__ocOuter.ends === window.__ocOuter.calls",
                                   timeout=WAIT_MS)
            calls, sent = page.evaluate("() => [window.__ocOuter.calls, window.__ocOuter.sent]")
            # One request per call (the page asked none again), each one asked twice by the worker
            # alone. Calls on their way together share one request (oc-sw.js shared()).
            assert sent == calls, (calls, sent)
            assert attempts and all(attempts), attempts
            assert len(attempts) % CUT_ATTEMPTS == 0 and len(attempts) <= CUT_ATTEMPTS * calls, (calls, attempts)
        finally:
            ctx.unroute("**" + PINNED_PATH, cut_always)
    finally:
        ctx.close()


def test_the_error_page_reloads_only_once(owui, browser):
    """The reload fails too: the page stays on the error page, and neither 'online' nor a
    network change reloads it again."""
    ctx, page = browser
    page.bring_to_front()
    chat, _ = new_chat(owui, "stub", "Chat Error Twice")
    opened(page, chat)
    fail = lambda route: route.abort("internetdisconnected")
    loads, stop = page_loads(page)
    page.evaluate(DROP_APP_FILE)
    ctx.route(APP_FILE, fail)
    try:
        page.reload()
        # The one reload, then its error page (the first error page ends in that reload).
        end = time.time() + WAIT_MS / 1000
        while len(loads) < 2:
            assert time.time() < end, "the page was never reloaded"
            page.wait_for_timeout(STATE_POLL_S * 1000)   # a poll; Playwright delivers the page's events meanwhile
        page.wait_for_function(f"() => ({ERROR_PAGE})() && ({RELOADED_FLAG})() === '1'", timeout=WAIT_MS)
        page.evaluate("() => { window.ocStayed = true; dispatchEvent(new Event('online')); }")
        assert page.evaluate("() => window.ocStayed === true")
        assert len(loads) == 2, loads
    finally:
        ctx.unroute(APP_FILE, fail)
        stop()
    opened(page, chat)   # a load that gets to the app clears the guard
    page.wait_for_function(f"() => ({RELOADED_FLAG})() === null", timeout=WAIT_MS)


# Longer than the navigation's 3 s network wait before this PR: with it, the kept app
# of the old version was used.
UPGRADED_PAGE_DELAY_S = 5
UPGRADED_VERSION = '{"version":"99.0.0-e2e","deployment_id":"e2e-upgrade"}'
UPGRADED_MARK = '<meta name="oc-e2e-build" content="upgraded">'


@needs_offline
def test_a_newer_open_webui_never_runs_the_kept_app(owui, browser):
    """The server is a newer Open WebUI (another /api/version) and its page is slow: the kept
    app of the old version is not used, the caches go, and the newer page opens and is kept
    with its version. Back on the old server, the same again the other way."""
    ctx, page = browser
    page.bring_to_front()
    chat, _ = new_chat(owui, "stub", "Chat Upgrade")
    warm(page, chat)
    real = urllib.request.urlopen(OWUI + "/api/version", timeout=30).read().decode()
    html = urllib.request.urlopen(OWUI + "/", timeout=30).read().decode().replace("<head>", "<head>" + UPGRADED_MARK, 1)
    class Slow(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            time.sleep(UPGRADED_PAGE_DELAY_S)   # the upgraded server's slow page
            body = html.encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        def log_message(self, *a):
            pass
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Slow)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    from_worker = []
    def upgraded_page(route):
        if route.request.service_worker is None:
            return route.fallback()
        from_worker.append(route.request.url)
        route.continue_(url=f"http://127.0.0.1:{srv.server_address[1]}/")
    def upgraded_version(route):
        if route.request.service_worker is None:
            return route.fallback()
        route.fulfill(status=200, content_type="application/json", body=UPGRADED_VERSION)
    ctx.route(f"**/c/{chat}", upgraded_page)
    ctx.route("**/api/version", upgraded_version)
    try:
        page.goto(f"{BASE}/c/{chat}", timeout=WAIT_MS)
        assert from_worker, "the service worker never asked the server for the page"
        # The kept app may open first; told the version differs, the page reloads onto the newer one.
        page.wait_for_function("() => !!document.querySelector('meta[name=oc-e2e-build]')", timeout=WAIT_MS)
        settled(page, f"() => ({SHELL_VERSION})().then((v) => v === {json.dumps(UPGRADED_VERSION)})")
    finally:
        ctx.unroute(f"**/c/{chat}", upgraded_page)
        ctx.unroute("**/api/version", upgraded_version)
        srv.shutdown()
    # The real server again: its version differs from the kept one, so its own page.
    page.goto(f"{BASE}/c/{chat}", timeout=WAIT_MS)
    page.locator("#chat-input").wait_for(timeout=WAIT_MS)
    page.wait_for_function("() => !document.querySelector('meta[name=oc-e2e-build]')", timeout=WAIT_MS)
    settled(page, f"() => ({SHELL_VERSION})().then((v) => v === {json.dumps(real)})")


def sw_const(name):
    return int(re.search(rf"^const {name} = (\d+);$", open(os.path.join(ROOT, "web", "oc-sw.js")).read(), re.M).group(1))


# How long the worker before ELI-352 waited for the network before it gave the kept app (oc-sw.js LIE_FI_MS).
LIE_FI_MS = sw_const("SLOW_3G_SLOWEST_MS") * sw_const("SILENT_FACTOR")
NAV_ANSWER_MS = "() => { const n = performance.getEntriesByType('navigation')[0]; return n.responseStart - n.fetchStart; }"


@needs_offline
def test_the_kept_app_opens_without_waiting_for_the_version(owui, browser):
    """The kept app (kept with its version) opens at once: the server's /api/version is asked
    alongside it, not before it."""
    ctx, page = browser
    page.bring_to_front()
    chat, _ = new_chat(owui, "stub", "Chat Instant")
    warm(page, chat)
    real = urllib.request.urlopen(OWUI + "/api/version", timeout=30).read()
    # The network answers only once the app is drawn: the app can never be waiting on it. Whether the
    # worker waited is its answer's time to the page, not the drawing's (that one grows with the host's load).
    drawn = threading.Event()
    class SlowVersion(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            drawn.wait(WAIT_MS / 1000)
            body, kind = (real, "application/json") if self.path == "/api/version" else (page_html, "text/html")
            self.send_response(200)
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        def log_message(self, *a):
            pass
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), SlowVersion)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    page_html = urllib.request.urlopen(OWUI + "/", timeout=30).read()
    def slow(route):
        if route.request.service_worker is None:
            return route.fallback()
        route.continue_(url=f"http://127.0.0.1:{srv.server_address[1]}{urllib.parse.urlsplit(route.request.url).path}")
    # A slow network: the page and the version both slow (a fast page alone would be used as it comes).
    ctx.route("**/api/version", slow)
    ctx.route(f"**/c/{chat}", slow)
    try:
        page.reload(wait_until="commit")
        page.locator("#chat-input").wait_for(timeout=WAIT_MS)
        waited = page.evaluate(NAV_ANSWER_MS)
        assert waited < LIE_FI_MS, f"the worker waited {waited:.0f} ms for the network"
    finally:
        drawn.set()
        ctx.unroute("**/api/version", slow)
        ctx.unroute(f"**/c/{chat}", slow)
        srv.shutdown()


def test_a_load_reads_the_users_valves_once(owui, pw):
    """Open WebUI navigates a few times while it starts; the page script reads the user's state
    (mutes, devices; with the cookie sign-in from the Worker's /oc-push-state) once for all of them. Notifications not asked yet (no subscription to save)."""
    chat, _ = new_chat(owui, "stub", "Chat One Read")
    body = json.dumps({"account": api("/api/v1/auths/", token=owui)["id"], "state": state(owui)}).encode()
    reads, answered = [], threading.Event()
    def answer(path):
        reads.append(path)
        answered.set()
        return body, "application/json"
    srv = slow_server(answer)
    ctx = chrome(pw)
    sign_in(ctx, owui)
    try:
        page = ctx.pages[0] if ctx.pages else ctx.new_page()
        page.goto(f"{BASE}/c/{chat}")
        page.locator("#chat-input").wait_for(timeout=WAIT_MS)
        # A slow answer (a slow network): Open WebUI's start navigations come while it is on its way.
        ctx.route("**/oc-push-state", lambda route: route.continue_(url=f"http://127.0.0.1:{srv.server_address[1]}/")
                  if route.request.method == "GET" else route.fallback())
        page.reload()
        page.locator("#chat-input").wait_for(timeout=WAIT_MS)
        assert answered.wait(WAIT_MS / 1000), "the page script never read the state"
        # Open WebUI's start navigations all came while that first read was on its way.
        assert len(reads) == 1, reads
    finally:
        ctx.close()
        srv.shutdown()


SLOW_ANSWER_S = 2   # a Slow 3G round trip


def slow_server(answer, delay=SLOW_ANSWER_S, gate=None):
    """A local server whose answers come late (or, with `gate`, only once it is set)."""
    class Slow(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            if gate is not None:
                gate.wait(WAIT_MS / 1000)
            else:
                time.sleep(delay)
            body, kind = answer(self.path)
            self.send_response(200)
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        def log_message(self, *a):
            pass
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Slow)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


@needs_offline
def test_the_kept_app_runs_while_the_version_check_gets_no_answer(owui, browser):
    """A network that says nothing (lie-fi): the kept app opens and draws the chat; the version
    check stays pending beside it, and nothing in the app waits for it."""
    ctx, page = browser
    page.bring_to_front()
    chat, _ = new_chat(owui, "stub", "Chat Silent")
    warm(page, chat)
    silent = threading.Event()
    # Let go at the end with the server's own version, as the kept app's: any other answer is a
    # new Open WebUI to the worker, which drops every cache and reloads the page into the next test.
    with urllib.request.urlopen(BASE + "/api/version", timeout=30) as r:
        same = r.read()
    srv = slow_server(lambda path: (same, "application/json"), gate=silent)
    def no_answer(route):
        if route.request.service_worker is None:
            return route.fallback()
        route.continue_(url=f"http://127.0.0.1:{srv.server_address[1]}/api/version")
    ctx.route("**/api/version", no_answer)
    try:
        page.reload(wait_until="commit")
        page.locator("#chat-input").wait_for(timeout=WAIT_MS)
        page.get_by_text("Chat Silent").first.wait_for(timeout=WAIT_MS)
        assert not silent.is_set()
    finally:
        ctx.unroute("**/api/version", no_answer)
        silent.set()
        srv.shutdown()


@needs_offline
def test_a_login_instead_of_a_version_drops_a_page_kept_without_one(owui, browser):
    """A page kept without its version (by an earlier worker) and an expired Access session: the
    login shows, and the kept page goes."""
    ctx, page = browser
    page.bring_to_front()
    chat, _ = new_chat(owui, "stub", "Chat Old Kept")
    warm(page, chat)
    page.evaluate("() => caches.open('oc-shell-v1').then((c) => c.delete('/_oc/version'))")
    login = "<html><body>Cloudflare Access login</body></html>"
    to_login = lambda r: r.fulfill(status=302, headers={"location": f"{BASE}/access-login"})
    ctx.route("**/access-login", lambda r: r.fulfill(status=200, content_type="text/html", body=login))
    ctx.route(f"**/c/{chat}", to_login)
    ctx.route("**/api/version", to_login)
    try:
        page.goto(f"{BASE}/c/{chat}")
        page.wait_for_url("**/access-login", timeout=WAIT_MS)
        settled(page, "() => caches.open('oc-shell-v1').then((c) => c.match('/')).then((r) => !r)")
    finally:
        ctx.unroute(f"**/c/{chat}"); ctx.unroute("**/api/version"); ctx.unroute("**/access-login")


MODEL_AVATARS = "img[src*='/models/model/profile/image']"
AVATARS_DRAWN = f"""() => {{ const i = [...document.querySelectorAll("{MODEL_AVATARS}")];
    return i.length > 0 && i.every((x) => x.complete && x.naturalWidth > 0); }}"""
COMPOSER_LOCKED = "() => !!document.getElementById('chat-input')?.closest('form')?.inert"
# Everything on the message box or above it that keeps a tap from raising a phone's keyboard
# (inert, readonly, disabled, inputmode none, not editable): [] when the box takes typing.
BOX_LOCKS = """() => { const b = document.getElementById('chat-input'); if (!b) return ['no box'];
  const why = []; if (!b.isContentEditable) why.push('not editable'); if (b.editor && !b.editor.isEditable) why.push('editor off');
  for (let e = b; e; e = e.parentElement) for (const n of ['inert', 'readonly', 'disabled', 'aria-readonly', 'aria-disabled'])
    if (e.hasAttribute(n) || (n === 'inert' && e.inert)) why.push((e.id || e.tagName) + ' ' + n);
  for (let e = b; e; e = e.parentElement) if (e.getAttribute('inputmode') === 'none') why.push((e.id || e.tagName) + ' inputmode none');
  return why; }"""
# From now on, every lock BOX_LOCKS looks for that is set on the box or above it, even if taken off again.
WATCH_LOCKS = """() => { window.__ocLocks = []; const names = ['inert', 'readonly', 'disabled', 'inputmode', 'contenteditable', 'aria-readonly', 'aria-disabled'];
  new MutationObserver((ms) => { const b = document.getElementById('chat-input');
    for (const m of ms) if (b && (m.target === b || m.target.contains(b)) && m.target.hasAttribute(m.attributeName)
        && !(m.attributeName === 'contenteditable' && m.target.getAttribute('contenteditable') === 'true'))
      window.__ocLocks.push((m.target.id || m.target.tagName) + ' ' + m.attributeName + '=' + m.target.getAttribute(m.attributeName)); })
    .observe(document.documentElement, {attributes: true, attributeFilter: names, subtree: true}); return 1; }"""
OFFLINE_TEXT = "Offline: messages are sent when you're back online"   # oc-push.js


@needs_offline
@pytest.mark.xfail(strict=True, reason="ELI-653: with the cookie sign-in, a load without a network ends on Open WebUI's sign-in page")
def test_offline_shows_a_pill_keeps_the_box_open_and_the_avatars(owui, browser):
    """Opened offline, the saved chat shows a pill, the model's picture (kept, not a broken
    image), and a message box that still takes text (a message sent then waits: the outbox)."""
    ctx, page = browser
    page.bring_to_front()
    chat, _ = new_chat(owui, "stub", "Chat Pill")
    warm(page, chat)
    page.wait_for_function(AVATARS_DRAWN, timeout=WAIT_MS)
    box = page.locator("#chat-input")
    pill = page.locator("#oc-offline")
    ctx.set_offline(True)
    try:
        page.reload(timeout=WAIT_MS)
        box.wait_for(timeout=WAIT_MS)
        pill.wait_for(timeout=WAIT_MS)
        assert pill.inner_text() == OFFLINE_TEXT
        page.wait_for_function(AVATARS_DRAWN, timeout=WAIT_MS)
        assert not page.evaluate(COMPOSER_LOCKED), "the message box is locked offline"
        assert page.evaluate(BOX_LOCKS) == [], "the message box can't take the keyboard offline"
        box.focus()
        page.keyboard.type("typed offline")
        assert "typed offline" in box.inner_text()
        shot(page, "web-push-offline-pill")
    finally:
        ctx.set_offline(False)
    pill.wait_for(state="detached", timeout=WAIT_MS)


@needs_offline
def test_the_network_going_with_the_chat_open_never_locks_the_box(owui, browser):
    """The network goes while the chat is on screen (a phone into airplane mode): the box is never
    made readonly, inert, disabled or keyboard-less on the way, not even for a moment, and a real
    click puts the focus in it and takes typing."""
    ctx, page = browser
    page.bring_to_front()
    chat, _ = new_chat(owui, "stub", "Chat Box Open " + uuid.uuid4().hex[:6])
    warm(page, chat)
    box = page.locator("#chat-input")
    page.evaluate(WATCH_LOCKS)
    ctx.set_offline(True)
    try:
        page.locator("#oc-offline").wait_for(timeout=WAIT_MS)
        assert page.evaluate(BOX_LOCKS) == [], "the message box can't take the keyboard offline"
        box.click()
        assert page.evaluate("() => !!document.activeElement?.closest('#chat-input')"), "a click doesn't focus the box"
        page.keyboard.type("typed after the network went")
        assert "typed after the network went" in box.inner_text()
        assert page.evaluate("() => window.__ocLocks") == [], "the box was locked on the way offline"
        page.evaluate("() => document.getElementById('chat-input').editor.commands.clearContent(true)")
    finally:
        ctx.set_offline(False)


@needs_offline
def test_another_user_on_the_same_browser_never_sees_the_first_users_chats(owui, pw):
    """User A's kept reads go when user B signs in on the same browser; offline, B's app shows
    none of A's chats."""
    a_chat, _ = new_chat(owui, "stub", "Chat Of User A " + uuid.uuid4().hex[:6])
    a_title = api(f"/api/v1/chats/{a_chat}", token=owui)["title"]
    b_cred = {"name": "E2E B", "email": f"b-{uuid.uuid4().hex[:8]}@e2e.example.com", "password": "e2e-pass-b"}
    b_token = api("/api/v1/auths/signup", b_cred)["token"]
    api("/api/v1/users/user/settings/update", {"ui": {"showChangelog": False}}, b_token)
    ctx = chrome(pw)
    try:
        page = ctx.pages[0] if ctx.pages else ctx.new_page()
        sign_in(ctx, owui)
        warm(page, a_chat)
        page.get_by_text(a_title).first.wait_for(timeout=WAIT_MS)
        a_caches = page.evaluate("() => caches.keys().then((ks) => ks.filter((k) => k.startsWith('oc-api-')))")
        assert any(k.startswith("oc-api-session-") for k in a_caches), a_caches
        # B signs in on this browser: A signs out, B uses the form.
        page.evaluate("() => fetch('/api/v1/auths/signout', {method: 'POST', credentials: 'include'}).then((r) => r.text())")
        sign_in(ctx, b_token)
        page.goto(BASE + "/")
        page.locator("#chat-input").wait_for(timeout=WAIT_MS)
        settled(page, "(a) => caches.keys().then((ks) => a.every(k => !ks.includes(k)))", a_caches)
        # B asks for A's chat by its address, as Open WebUI would: the server's answer, never A's kept copy.
        got = page.evaluate("""(c) => fetch('/api/v1/chats/' + c)
            .then(async (r) => ({status: r.status, kept: r.headers.get('x-oc-kept'), body: await r.text()}))""", a_chat)
        assert got["status"] != 200 and not got["kept"] and a_title not in got["body"], got
        ctx.set_offline(True)
        page.reload(timeout=WAIT_MS)
        # The app, or its sign-in page (0.14.2+ offline, ELI-653): neither shows anything of A's.
        page.locator("#chat-input, #email").first.wait_for(timeout=WAIT_MS)
        assert page.get_by_text(a_title).count() == 0
        found = page.evaluate("""(c) => caches.keys().then(async (ks) => {
            for (const k of ks) if (await (await caches.open(k)).match(location.origin + '/api/v1/chats/' + c)) return k;
            return null; })""", a_chat)
        assert found is None, found
    finally:
        ctx.close()


UPDATING_PILL = "#oc-updating"


def say(token, chat_id, message_id, text):
    """The chat's assistant message says `text` on the server (a reply that came in elsewhere)."""
    c = api(f"/api/v1/chats/{chat_id}", token=token)["chat"]
    c["history"]["messages"][message_id].update({"content": text, "done": True})
    c["messages"] = list(c["history"]["messages"].values())
    api(f"/api/v1/chats/{chat_id}", {"chat": {"history": c["history"], "messages": c["messages"]}}, token)


# What is slow: the chat and what hangs on it, its running tasks. Not the app's start (account, settings, models) nor the short
# lists (tools, machines): with the cookie sign-in the worker keeps none of those, so held, no chat is drawn at all.
HELD = re.compile(r"^/api/(v1/chats/[0-9a-f]{8}-|tasks/chat/)")


def slow_network(ctx, token, chat_id):
    """A slow network: every read a chat is drawn from (HELD; the worker's or the page's own) waits at a gate, then gets the server's
    answer as it is. The
    worker's own reads (its cookie, a notification's reply) go at once. Returns the gate and a
    function that undoes it."""
    gate = threading.Event()

    class Held(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            gate.wait(WAIT_MS / 1000)
            req = urllib.request.Request(OWUI + self.path, headers={"Authorization": "Bearer " + live_token(token)})
            try:
                r = urllib.request.urlopen(req, timeout=30)
                status, kind, body = r.status, r.headers.get("Content-Type", "application/json"), r.read()
            except urllib.error.HTTPError as err:
                status, kind, body = err.code, err.headers.get("Content-Type", "application/json"), err.read()
            self.send_response(status)
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *a):
            pass
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Held)
    threading.Thread(target=srv.serve_forever, daemon=True).start()

    def held(route):
        # The page's own reads too (those the worker lets through go from the page).
        if route.request.method != "GET" or not HELD.match(urllib.parse.urlsplit(route.request.url).path):
            return route.fallback()
        # The worker's own read (a notification's reply) goes at once: Open WebUI's say they are JSON, the worker's own do not.
        if route.request.service_worker is not None and "content-type" not in route.request.headers:
            return route.fallback()
        note("held", f"sw={route.request.service_worker is not None} {route.request.url}")
        u = urllib.parse.urlsplit(route.request.url)
        route.continue_(url=f"http://127.0.0.1:{srv.server_address[1]}{u.path}" + (f"?{u.query}" if u.query else ""))
    ctx.route("**/api/**", held)

    def undo():
        ctx.unroute("**/api/**", held)
        gate.set()
        srv.shutdown()
    return gate, undo


def warm_kept(page, chat):
    """warm(): the chat is kept. (With the cookie sign-in of Open WebUI 0.14.2+ the tools and machines lists are not:
    the worker keeps no other read of a user it has not checked.)"""
    warm(page, chat)


# ELI-651 (Eliav: the last messages were missing) and ELI-364 (B): the kept copy may be on screen first, but never looking
# current. __ocUnmarked: the chat was once drawn with `old` and not `new` while nothing said "Updating…".
STALE_WATCH = """([old, newer]) => { window.__ocUnmarked = false;
  new MutationObserver(() => {
    const text = document.body?.innerText || '';
    if (text.includes(old) && !text.includes(newer) && !document.getElementById('oc-updating')) window.__ocUnmarked = true;
  }).observe(document.documentElement, {childList: true, subtree: true, characterData: true}); }"""
TIME_ORIGIN = "() => performance.timeOrigin"   # a document's identity: another one after a reload


def swapped_in(page, release, old, new):
    """The kept copy is on screen and marked while the server has not answered; then it answers, and what came in is there:
    in the same document (no reload), the mark gone, the chat never drawn stale and unmarked."""
    page.get_by_text(old).first.wait_for(timeout=SHOWN_SOON_MS)
    assert page.evaluate("() => window.ocChatFromKept") is True, "the worker does not know this build's chat view (oc-sw.js CHAT_VIEW)"
    page.locator(UPDATING_PILL).wait_for(timeout=SHOWN_SOON_MS)
    assert page.get_by_text(new).count() == 0
    origin = page.evaluate(TIME_ORIGIN)
    note("gate", "released")
    release()
    try:
        page.get_by_text(new).first.wait_for(timeout=WAIT_MS)
        page.locator(UPDATING_PILL).wait_for(state="detached", timeout=WAIT_MS)
    except Exception:
        print(sw_diagnostics(page), "\nkept state:", page.evaluate("() => JSON.stringify(window.ocPushKept)"))
        raise
    assert page.evaluate(TIME_ORIGIN) == origin, "the page was loaded again"
    assert not page.evaluate("() => window.__ocUnmarked"), f"the chat was drawn without {new!r} and nothing said so"


TOO_EARLY = 425   # the page's own answer to a send on a kept copy (oc-push.js)
SHOWN_SOON_MS = 5000   # a CI machine's drawing time; the chat's own read never answers before it


@needs_chats
def test_a_chat_opened_before_shows_its_kept_copy_marked_and_then_the_networks_without_a_reload(owui, pw):
    """ELI-651, ELI-364: opened again with the network slow (a long chat on a phone), a chat that got a reply while it was away
    shows the copy kept of it at once, marked, and that reply as soon as the server answers. The same from a
    notification's tap while another chat is open. Its own browser."""
    tag = uuid.uuid4().hex[:6]
    chat, answer = new_chat(owui, "stub", "Chat Kept " + tag)
    other, _ = new_chat(owui, "stub", "Chat Other " + tag)
    say(owui, chat, answer, "Kept reply " + tag)
    ctx = chrome(pw)
    try:
        page = sign_in(ctx, owui)
        warm_kept(page, chat)
        ctx.add_init_script(f"({STALE_WATCH})({json.dumps(['Kept reply ' + tag, 'Fresh reply ' + tag])})")
        say(owui, chat, answer, "Fresh reply " + tag)   # came in while the chat was closed
        gate, undo = slow_network(ctx, owui, chat)
        try:
            page.reload()
            swapped_in(page, gate.set, "Kept reply " + tag, "Fresh reply " + tag)
        finally:
            undo()
        # Another chat open; a notification for this one, a newer reply on the server.
        page.goto(f"{BASE}/c/{other}")
        page.locator("#chat-input").wait_for(timeout=WAIT_MS)
        say(owui, chat, answer, "Newest reply " + tag)
        page.evaluate(f"({STALE_WATCH})({json.dumps(['Fresh reply ' + tag, 'Newest reply ' + tag])})")
        gate, undo = slow_network(ctx, owui, chat)
        try:
            tap(page, "", {"chat_id": chat, "url": f"/c/{chat}"})
            page.wait_for_function("(c) => location.pathname === '/c/' + c", arg=chat, timeout=WAIT_MS)
            swapped_in(page, gate.set, "Fresh reply " + tag, "Newest reply " + tag)
        finally:
            undo()
    finally:
        ctx.close()


SETTLED_S = 60   # oc-sw.js


class HeldRead:
    """Requests that match wait, unanswered, until release()."""
    def __init__(self, ctx, pattern):
        self.ctx, self.pattern, self.waiting, self.held = ctx, pattern, [], True
        ctx.route(pattern, self._route)

    def _route(self, route):
        if self.held:
            self.waiting.append(route)
        else:
            route.continue_()

    def release(self, url=None):
        """`url`: who answers instead of the server (dripping())."""
        # Continued before the unroute: Playwright itself continues what still waits when a route is removed.
        self.held = False
        waiting, self.waiting = self.waiting, []
        for route in waiting:
            route.continue_(**({"url": url} if url else {}))
        self.ctx.unroute(self.pattern)


@needs_chats
def test_a_chat_opened_before_and_not_changed_since_shows_while_the_server_is_slow_with_it(owui, pw):
    """ELI-364: switched to after the app was loaded again, a chat this device has kept and nobody changed since is on
    screen while the server has not answered its read yet (long chats take seconds). With the real sign-in: Open WebUI
    0.14.2 stopped sending the header the kept copy depended on, and no test noticed."""
    tag = uuid.uuid4().hex[:6]
    chat, answer = new_chat(owui, "stub", "Chat Unchanged " + tag)
    other, _ = new_chat(owui, "stub", "Chat Elsewhere " + tag)
    say(owui, chat, answer, "Unchanged reply " + tag)
    ctx = chrome(pw)
    try:
        page = sign_in(ctx, owui)
        # A copy counts as current only when it was read well after the chat's last change (oc-sw.js SETTLED_S).
        time.sleep(max(0, api(f"/api/v1/chats/{chat}", token=owui)["updated_at"] + SETTLED_S + 1 - time.time()))
        warm_kept(page, chat)
        page.goto(f"{BASE}/c/{other}")   # the app loaded again: nothing in Open WebUI's memory
        link = sidebar_link(page, chat)
        only_the_chat = re.compile(rf"/api/v1/chats/{chat}$")
        gate = HeldRead(ctx, only_the_chat)
        try:
            link.click()
            page.get_by_text("Unchanged reply " + tag).first.wait_for(timeout=SHOWN_SOON_MS)
            assert gate.waiting, "the chat's own read was never slow: this shows nothing"
            # Not changed: the server's chat list says so, and the mark goes with the chat's own read still not answered.
            page.locator(UPDATING_PILL).wait_for(state="detached", timeout=SHOWN_SOON_MS)
        finally:
            gate.release()
    finally:
        ctx.close()


def add_turn(token, chat_id, question, reply_text):
    """A question and its finished reply at the end of the chat, on the server (another device). Returns the reply's id."""
    c = api(f"/api/v1/chats/{chat_id}", token=token)["chat"]
    hist = c["history"]
    q, a, last = str(uuid.uuid4()), str(uuid.uuid4()), hist["currentId"]
    hist["messages"][last].setdefault("childrenIds", []).append(q)
    hist["messages"][q] = {"id": q, "role": "user", "content": question, "parentId": last, "childrenIds": [a], "models": ["stub"]}
    hist["messages"][a] = {"id": a, "role": "assistant", "content": reply_text, "parentId": q, "childrenIds": [], "model": "stub", "done": True}
    hist["currentId"] = a
    api(f"/api/v1/chats/{chat_id}", {"chat": {"history": hist, "messages": list(hist["messages"].values())}}, token)
    return a


def reopened_behind(ctx, page, token, chat, other, tag):
    """The app loaded again on another chat, `chat` kept but behind by one turn; its read is held and it is opened from the
    sidebar. Returns (the held read, the new reply's id)."""
    page.goto(f"{BASE}/c/{other}")
    newest = add_turn(token, chat, "Away question " + tag, "Away reply " + tag)
    link = sidebar_link(page, chat)
    gate = HeldRead(ctx, re.compile(rf"/api/v1/chats/{chat}$"))
    link.click()
    page.locator(UPDATING_PILL).wait_for(timeout=SHOWN_SOON_MS)
    page.wait_for_function("(c) => location.pathname === '/c/' + c", arg=chat, timeout=WAIT_MS)
    return gate, newest


SCROLLER = "document.getElementById('messages-container')"
STILL_PX = 2   # rounding


@needs_chats
@pytest.mark.parametrize("reading", ["at the bottom", "further up"])
def test_the_new_messages_come_in_without_a_jump(owui, pw, reading):
    """ELI-364: who reads at the bottom stays at the bottom; who reads further up stays on the line he is on."""
    tag = uuid.uuid4().hex[:6]
    chat = big_chat(owui, "stub", "Chat Scroll " + tag, size=400_000, per=8_000)
    other, _ = new_chat(owui, "stub", "Chat Elsewhere " + tag)
    ctx = chrome(pw)
    try:
        page = sign_in(ctx, owui)
        warm_kept(page, chat)
        gate, newest = reopened_behind(ctx, page, owui, chat, other, tag)
        try:
            at_bottom = f"() => {{ const s = {SCROLLER}; return !!s && s.scrollHeight > 2 * s.clientHeight && s.scrollHeight - s.scrollTop - s.clientHeight < 5; }}"
            page.wait_for_function(at_bottom, timeout=WAIT_MS)
            line = f"""() => {{ const top = {SCROLLER}.getBoundingClientRect().top;
                const m = [...document.querySelectorAll('[id^="message-"]')].find((e) => e.getBoundingClientRect().bottom > top + 50);
                return m && {{id: m.id, y: m.getBoundingClientRect().top - top}}; }}"""
            if reading == "further up":
                box = page.locator("#messages-container").bounding_box()
                page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
                page.mouse.wheel(0, -1500)
                page.wait_for_function(f"() => {{ const s = {SCROLLER}; return s.scrollHeight - s.scrollTop - s.clientHeight > 1000; }}", timeout=WAIT_MS)
                page.wait_for_timeout(500)   # the wheel's smooth scrolling has ended
            before = page.evaluate(line)
        finally:
            gate.release()
        page.locator(UPDATING_PILL).wait_for(state="detached", timeout=WAIT_MS)
        if reading == "at the bottom":
            page.get_by_text("Away reply " + tag).first.wait_for(timeout=WAIT_MS)
            page.wait_for_function(at_bottom, timeout=WAIT_MS)
        else:
            page.wait_for_timeout(1000)   # a jump that comes late would be here
            after = page.evaluate(line)
            assert after["id"] == before["id"] and abs(after["y"] - before["y"]) <= STILL_PX, (before, after)
    finally:
        ctx.close()


@needs_chats
def test_a_message_sent_after_the_check_hangs_on_the_newest_one_and_none_can_go_before_it(owui, pw):
    """ELI-364: while the kept copy is on screen nothing can be sent from it; the first message after hangs on the reply
    that came in on another device, not on the kept copy's last one."""
    tag = uuid.uuid4().hex[:6]
    chat, answer = new_chat(owui, "stub", "Chat Send " + tag)
    say(owui, chat, answer, "Kept reply " + tag)   # finished: a copy that ends in a running reply is not opened from
    other, _ = new_chat(owui, "stub", "Chat Elsewhere " + tag)
    ctx = chrome(pw)
    try:
        page = sign_in(ctx, owui)
        warm_kept(page, chat)
        gate, newest = reopened_behind(ctx, page, owui, chat, other, tag)
        try:
            assert not page.evaluate(COMPOSER_LOCKED), "only the sending waits"
            refused = page.evaluate("""(c) => fetch('/api/chat/completions', {method: 'POST', headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({chat_id: c, model: 'stub', messages: []})}).then((r) => r.status)""", chat)
            assert refused == TOO_EARLY
        finally:
            gate.release()
        page.wait_for_function(BOX_TAKES_TEXT, timeout=WAIT_MS)
        page.locator("#chat-input").click()
        page.keyboard.type("sent after " + tag)
        page.keyboard.press("Enter")
        end = time.time() + WAIT_MS / 1000
        mine = None
        while time.time() < end and not mine:
            mine = next((m for m in history(owui, chat)["messages"].values() if m.get("content") == "sent after " + tag), None)
            page.wait_for_timeout(STATE_POLL_S * 1000)
        assert mine and mine["parentId"] == newest, (mine, newest)
    finally:
        ctx.close()


BOX = "#chat-input"
DOT_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="   # one pixel
HELD_BUTTON = "#send-message-button[aria-busy=true]"
NOTICE = "#oc-push-notice"
# From now on: every time the box loses the focus, or is another element than now.
WATCH_BOX = """() => { const box = document.getElementById('chat-input'); window.__ocBox = [];
  document.addEventListener('focusout', (e) => { if (box.contains(e.target)) window.__ocBox.push('focus lost'); }, true);
  new MutationObserver(() => { if (document.getElementById('chat-input') !== box) window.__ocBox.push('another box'); })
    .observe(document.documentElement, {childList: true, subtree: true}); }"""


@contextlib.contextmanager
def on_the_kept_copy(owui, pw, tag):
    """A chat on screen from its kept copy, behind by one turn, its read held: (ctx, page, chat, another chat, the held read, the
    newest reply's id)."""
    chat, answer = new_chat(owui, "stub", "Chat Held " + tag)
    say(owui, chat, answer, "Kept reply " + tag)
    other, _ = new_chat(owui, "stub", "Chat Elsewhere " + tag)
    ctx = chrome(pw)
    try:
        page = sign_in(ctx, owui)
        warm_kept(page, chat)
        gate, newest = reopened_behind(ctx, page, owui, chat, other, tag)
        try:
            yield ctx, page, chat, other, gate, newest
        finally:
            gate.release()
    finally:
        ctx.close()


def switch(page, chat):
    """To another chat inside the page, also while a phone's sidebar is still sliding away from the switch before."""
    page.wait_for_function(f"""(c) => {{ const a = document.querySelector(`#sidebar a[href="/c/${{c}}"]`);
        (a || {OPEN_SIDEBAR}[0])?.click(); return !!a; }}""", arg=chat, timeout=WAIT_MS, polling=MENU_DRAWN_WAIT_MS)
    page.wait_for_function("(c) => location.pathname === '/c/' + c", arg=chat, timeout=WAIT_MS)


def sent(token, chat, text):
    return [m for m in history(token, chat)["messages"].values() if m["role"] == "user" and m.get("content") == text]


def current(page, tag):
    """The server's copy is on screen."""
    page.get_by_text("Away reply " + tag).first.wait_for(timeout=WAIT_MS)
    page.locator(UPDATING_PILL).wait_for(state="detached", timeout=WAIT_MS)


@needs_chats
@pytest.mark.parametrize("before, across, after", [("typed before ", "and across ", "and after"), ("לפני ", "ובזמן ", "ואחרי")], ids=["English", "Hebrew"])
def test_typing_goes_on_while_the_newer_copy_replaces_the_old_one(owui, pw, before, across, after):
    """ELI-364: the box keeps its text, the focus and a word being composed (a phone's keyboard) the whole time, also at the moment
    the newer copy comes in. Every key pressed meanwhile is there."""
    tag = uuid.uuid4().hex[:6]
    with on_the_kept_copy(owui, pw, tag) as (ctx, page, _chat, _other, gate, _newest):
        page.locator(BOX).click()
        page.evaluate(WATCH_BOX)
        page.evaluate(WATCH_LOCKS)
        page.keyboard.type(before)
        keyboard = ctx.new_cdp_session(page)
        for n in range(1, len(across)):   # a word being composed, underlined, not yet in the text for good
            keyboard.send("Input.imeSetComposition", {"text": across[:n], "selectionStart": n, "selectionEnd": n})
            if n == 2:
                gate.release()
        typed = 0
        while page.locator(UPDATING_PILL).count():   # keys go on until the newer copy is there
            typed += 1
            keyboard.send("Input.imeSetComposition", {"text": across.strip() + "x" * typed, "selectionStart": 1, "selectionEnd": 1})
        current(page, tag)
        keyboard.send("Input.insertText", {"text": across})   # the word is done
        page.keyboard.type(after)
        shot(page, "web-push-typed-across")
        assert page.locator(BOX).inner_text().strip() == before + across + after
        assert page.evaluate("() => window.__ocBox") == [], "the box lost the focus or was replaced"
        assert page.evaluate("() => window.__ocLocks") == []


@needs_chats
@pytest.mark.parametrize("how", ["Enter twice", "Enter and the button", "with a file"])
def test_a_message_sent_on_the_kept_copy_waits_for_the_newer_one_and_goes_once(owui, pw, how):
    """ELI-364: held, shown at the button, the text still in the box; then sent, once, after the newest message."""
    tag = uuid.uuid4().hex[:6]
    text = "held " + tag
    with on_the_kept_copy(owui, pw, tag) as (_ctx, page, chat, _other, gate, newest):
        if how == "with a file":
            page.locator("input[type=file]").first.set_input_files({"name": "held.png", "mimeType": "image/png", "buffer": base64.b64decode(DOT_PNG)})
            page.locator("#message-input-container img").first.wait_for(timeout=WAIT_MS)
        page.locator(BOX).click()
        page.keyboard.type(text)
        page.keyboard.press("Enter")
        page.locator(HELD_BUTTON).wait_for(timeout=WAIT_MS)
        shot(page, "web-push-held-send")
        if how == "Enter and the button":
            page.locator("#send-message-button").click()
        elif how == "Enter twice":
            page.keyboard.press("Enter")
        assert page.locator(BOX).inner_text().strip() == text
        assert page.evaluate("() => !!document.activeElement?.closest('#chat-input')") or how == "Enter and the button"
        assert sent(owui, chat, text) == []
        gate.release()
        until(page, "the held message never went", lambda: sent(owui, chat, text))
        page.wait_for_timeout(DRAFT_RESTORE_WAIT_MS)   # a second one would be here
        mine = sent(owui, chat, text)
        assert len(mine) == 1 and mine[0]["parentId"] == newest, (mine, newest)
        assert len(mine[0].get("files") or []) == (1 if how == "with a file" else 0)
        assert page.locator(BOX).inner_text().strip() == "" and page.locator(HELD_BUTTON).count() == 0


@needs_chats
@pytest.mark.parametrize("what", ["a reload", "another chat", "a changed text", "the check takes long", "the check fails"])
def test_a_held_message_that_does_not_go_stays_a_draft_in_its_chat(owui, pw, what):
    """ELI-364: nothing is sent, then or later, and the text is in the box of the chat it was written in, nowhere else."""
    tag = uuid.uuid4().hex[:6]
    text = "held " + tag
    with on_the_kept_copy(owui, pw, tag) as (ctx, page, chat, other, gate, _newest):
        page.locator(BOX).click()
        page.keyboard.type(text)
        page.keyboard.press("Enter")
        page.locator(HELD_BUTTON).wait_for(timeout=WAIT_MS)
        if what == "a reload":
            page.reload()
            page.locator(BOX).wait_for(timeout=WAIT_MS)
        elif what == "another chat":
            switch(page, other)
        elif what == "a changed text":
            page.keyboard.type(" more")
            page.locator(HELD_BUTTON).wait_for(state="detached", timeout=SHOWN_SOON_MS)
        else:
            if what == "the check fails":
                for route in gate.waiting:
                    route.fulfill(status=502, body="{}", content_type="application/json")
                gate.waiting.clear()
            page.locator(NOTICE).get_by_text("Not sent").wait_for(timeout=WAIT_MS)
            shot(page, "web-push-held-not-sent")
            assert page.locator(HELD_BUTTON).count() == 0
        gate.release()
        if what == "another chat":
            page.wait_for_timeout(DRAFT_RESTORE_WAIT_MS)
            assert page.locator(BOX).inner_text().strip() == "" and sent(owui, other, text) == []
            switch(page, chat)
        elif what == "the check fails":
            page.evaluate("() => document.dispatchEvent(new Event('visibilitychange'))")   # looked at again
        current(page, tag)
        page.wait_for_timeout(DRAFT_RESTORE_WAIT_MS)   # a late send would be here
        assert page.locator(BOX).inner_text().strip() == text + (" more" if what == "a changed text" else "")
        assert sent(owui, chat, text) == [] and page.locator(HELD_BUTTON).count() == 0


def overview_beside(token, chat):
    """The chat's saved view in Open WebUI: a split screen, the chat and its Overview."""
    def group(tab):
        return {"id": "group-" + tab, "tabIds": [tab], "activeId": tab}
    def leaf(tab):
        return {"type": "group", "groupId": "group-" + tab}
    api(f"/api/v1/chats/{chat}/view", {"state": {"schemaVersion": 1, "selectedTerminalId": None, "panels": {
        "tabs": [{"id": "main-chat", "kind": "chat", "label": "Chat"}, {"id": "overview", "kind": "overview", "label": "Overview"}],
        "activeId": "main-chat", "history": ["main-chat"], "groups": [group("main-chat"), group("overview")], "activeGroupId": "group-main-chat",
        "layout": {"type": "split", "id": "split", "direction": "horizontal", "ratio": 0.5, "first": leaf("main-chat"), "second": leaf("overview")}}}}, token)


def second_branch(token, chat, text):
    """Another reply to the chat's first question, beside the one it is on. Returns its id."""
    c = api(f"/api/v1/chats/{chat}", token=token)["chat"]
    hist, a = c["history"], str(uuid.uuid4())
    first = next(m for m in hist["messages"].values() if m["role"] == "user" and not m["parentId"])
    first["childrenIds"].insert(0, a)
    hist["messages"][a] = {"id": a, "role": "assistant", "content": text, "parentId": first["id"], "childrenIds": [], "model": "stub", "done": True}
    api(f"/api/v1/chats/{chat}", {"chat": {"history": hist, "messages": list(hist["messages"].values())}}, token)
    return a


def on_screen(page, text):
    return page.locator("#messages-container").get_by_text(text)


# A click on that message of the Overview just before the page script hears that the server's copy is on screen, or just after.
CLICK_AT_THE_SWAP = """([node, after]) => { const f = window.ocChatCurrent, click = () => document.querySelector(node).firstElementChild.click();
  window.ocChatCurrent = (...a) => { window.ocChatCurrent = f; if (!after) click(); f(...a); if (after) click(); }; }"""


@needs_chats
@pytest.mark.parametrize("when", ["updating", "just before the swap", "just after it"])
def test_a_click_in_the_overview_never_saves_the_kept_copy_over_the_servers(owui, pw, when):
    """ELI-364: Open WebUI saves the whole chat on screen when a message is picked in its Overview. From a kept copy that put
    back what another device had changed since. The branch picked is on screen at once and stays."""
    tag = uuid.uuid4().hex[:6]
    chat, answer = new_chat(owui, "stub", "Chat Overview " + tag)
    say(owui, chat, answer, "Kept reply " + tag)
    branch = second_branch(owui, chat, "Other branch " + tag)
    other, _ = new_chat(owui, "stub", "Chat Elsewhere " + tag)
    overview_beside(owui, chat)
    ctx = chrome(pw)
    try:
        page = sign_in(ctx, owui)
        page.set_viewport_size({"width": 1400, "height": 900})   # wide enough for a split screen
        saves = []
        warm_kept(page, chat)
        say(owui, chat, answer, "Edited elsewhere " + tag)
        gate, newest = reopened_behind(ctx, page, owui, chat, other, tag)
        page.on("response", lambda r: saves.append(r.status) if r.request.method == "POST" and r.url.endswith("/api/v1/chats/" + chat) else None)
        node = lambda m: f".svelte-flow__node[data-id='{m}']"   # noqa: E731
        try:
            page.locator(node(branch)).wait_for(timeout=WAIT_MS)
            on_screen(page, "Kept reply " + tag).wait_for(timeout=WAIT_MS)
            if when == "updating":
                page.locator(node(branch)).click()
                on_screen(page, "Other branch " + tag).wait_for(timeout=SHOWN_SOON_MS)
                page.wait_for_timeout(1000)   # its save would have left
                assert page.locator(UPDATING_PILL).count() == 1
                shot(page, "web-push-overview-updating")
            else:
                page.evaluate(CLICK_AT_THE_SWAP, [node(branch), when == "just after it"])
        finally:
            gate.release()
        page.locator(UPDATING_PILL).wait_for(state="detached", timeout=WAIT_MS)
        on_screen(page, "Other branch " + tag).wait_for(timeout=WAIT_MS)
        page.wait_for_timeout(NOTHING_SENT_S * 1000)   # a late save would be there
        assert on_screen(page, "Other branch " + tag).count() == 1 and on_screen(page, "Away reply " + tag).count() == 0
        errors = page.locator("[data-sonner-toast]").all_inner_texts()
        assert errors == [], errors
        hist = history(owui, chat)
        assert hist["messages"][answer]["content"] == "Edited elsewhere " + tag and newest in hist["messages"]
        if when == "updating":
            assert saves == [] and hist["currentId"] == newest
        # And right after it a pick is saved again, from the server's copy.
        saves.clear()
        # On the node itself: the tree has moved to the message picked, and after a click in the instant of the swap Open WebUI's
        # flow chart can leave its boxes undrawn.
        page.evaluate("(n) => document.querySelector(n).firstElementChild.click()", node(answer))
        on_screen(page, "Away reply " + tag).wait_for(timeout=WAIT_MS)
        until(page, "the pick was not saved", lambda: saves)
        hist = history(owui, chat)
        assert saves == [200] and hist["currentId"] == newest and hist["messages"][answer]["content"] == "Edited elsewhere " + tag
    finally:
        ctx.close()


def reply_of(token, chat, text):
    return next(i for i, m in history(token, chat)["messages"].items() if m["content"] == text)


@needs_chats
def test_an_edit_asked_for_while_updating_opens_on_the_servers_copy_and_is_saved(owui, pw):
    """ELI-364: a click on Edit is held, then opens the message as the server has it; what is saved goes, and nothing newer is lost."""
    tag = uuid.uuid4().hex[:6]
    with on_the_kept_copy(owui, pw, tag) as (_ctx, page, chat, _other, gate, newest):
        mine = reply_of(owui, chat, "Kept reply " + tag)
        message = page.locator(f"#message-{mine}")
        message.locator("button[aria-label=Edit]").click(force=True)
        page.locator("button[aria-label=Edit][aria-busy=true]").wait_for(timeout=SHOWN_SOON_MS)
        assert message.locator("textarea").count() == 0
        gate.release()
        message.locator("textarea").wait_for(timeout=WAIT_MS)
        current(page, tag)
        message.locator("textarea").fill("Edited here " + tag)
        page.locator("#confirm-edit-message-button").click()
        until(page, "the edit was not saved", lambda: history(owui, chat)["messages"][mine]["content"] == "Edited here " + tag)
        assert history(owui, chat)["currentId"] == newest


@needs_chats
@pytest.mark.parametrize("ends", ["the server answers", "the server is silent"])
def test_an_edit_saved_while_updating_is_never_lost(owui, pw, ends):
    """ELI-364: an edit already open when the chat begins to update (made so here with the page script's own hook; Open WebUI starts
    an update only as it opens a chat). Save is held, the text stays in its box; it is saved once, or that it was not is said."""
    tag = uuid.uuid4().hex[:6]
    with on_the_kept_copy(owui, pw, tag) as (_ctx, page, chat, _other, gate, newest):
        gate.release()
        current(page, tag)
        mine, text = reply_of(owui, chat, "Kept reply " + tag), "Edited here " + tag
        message = page.locator(f"#message-{mine}")
        message.locator("button[aria-label=Edit]").click(force=True)
        message.locator("textarea").fill(text)
        page.evaluate("(c) => window.ocChatRefresh(c)", chat)
        save = page.locator("#confirm-edit-message-button")
        save.click()
        if ends == "the server answers":
            page.wait_for_timeout(1000)   # a save let through would be there
            assert history(owui, chat)["messages"][mine]["content"] == "Kept reply " + tag
            assert message.locator("textarea").input_value() == text
            page.evaluate("(c) => window.ocChatCurrent(c)", chat)
        else:
            page.locator(NOTICE).get_by_text("Not done").wait_for(timeout=WAIT_MS)
            shot(page, "web-push-edit-not-done")
            assert message.locator("textarea").input_value() == text
            assert history(owui, chat)["messages"][mine]["content"] == "Kept reply " + tag
            page.evaluate("(c) => window.ocChatCurrent(c)", chat)
            save.click()
        until(page, "the edit was not saved", lambda: history(owui, chat)["messages"][mine]["content"] == text)
        assert history(owui, chat)["currentId"] == newest


@needs_chats
def test_a_rating_given_while_updating_is_kept(owui, pw):
    """ELI-364: held, then given once, on the server's copy."""
    tag = uuid.uuid4().hex[:6]
    with on_the_kept_copy(owui, pw, tag) as (_ctx, page, chat, _other, gate, newest):
        mine, asked = reply_of(owui, chat, "Kept reply " + tag), []
        page.on("request", lambda r: asked.append(r.url) if r.method == "POST" and r.url.endswith("/evaluations/feedback") else None)   # a new one
        page.locator(f"#message-{mine} button[aria-label='Good Response']").click(force=True)
        page.wait_for_timeout(1000)
        assert asked == []
        gate.release()
        until(page, "the rating was not saved", lambda: (history(owui, chat)["messages"][mine].get("annotation") or {}).get("rating") == 1)
        page.wait_for_timeout(1000)
        assert len(asked) == 1 and newest in history(owui, chat)["messages"], asked


@needs_chats
def test_a_menu_open_during_the_swap_stays_open_and_works(owui, pw):
    """ELI-364: the server's copy comes on screen under an open menu (the model's): it stays, and what is chosen in it is saved."""
    tag = uuid.uuid4().hex[:6]
    with on_the_kept_copy(owui, pw, tag) as (_ctx, page, chat, _other, gate, newest):
        page.locator("button[id^='model-selector']").first.click()
        item = page.locator("[data-value='slow'], [role=option]:has-text('Slow')").first
        item.wait_for(timeout=WAIT_MS)
        gate.release()
        current(page, tag)
        assert item.is_visible(), "the menu closed under the hand"
        item.click()
        until(page, "the model was not saved", lambda: api(f"/api/v1/chats/{chat}", token=owui)["chat"].get("models") == ["slow"])
        assert history(owui, chat)["currentId"] == newest


@needs_chats
def test_a_chat_in_a_tab_beside_waits_for_the_servers_copy_and_takes_a_message(owui, pw):
    """ELI-364: the page script marks only the page's own chat as updating. One in a tab of the panel never comes from its kept
    copy, and a message sent there goes."""
    tag = uuid.uuid4().hex[:6]
    parent, answer = new_chat(owui, "stub", "Chat Parent " + tag)
    say(owui, parent, answer, "Parent reply " + tag)
    side, msg = side_chat(owui, parent, "a side question " + tag)
    say(owui, side, msg, "Kept side reply " + tag)
    ctx = chrome(pw)
    try:
        page = sign_in(ctx, owui)
        page.set_viewport_size({"width": 1400, "height": 900})
        warm_kept(page, side)
        add_turn(owui, side, "Away question " + tag, "Away reply " + tag)
        page.goto(f"{BASE}/c/{parent}")
        page.get_by_text("Away reply " + tag).first.wait_for(timeout=WAIT_MS)
        assert side not in page.evaluate("() => window.ocPushKept.kept")
        box = page.locator("[id^='chat-panel-'] [contenteditable=true]").last
        box.click()
        page.keyboard.type("sent beside " + tag)
        page.keyboard.press("Enter")
        until(page, "the message in the tab never went", lambda: sent(owui, side, "sent beside " + tag))
    finally:
        ctx.close()


@needs_chats
def test_a_chat_left_while_updating_is_not_shown_beside_from_its_old_copy(owui, pw):
    """ELI-732: a chat left before the server's copy came is in Open WebUI's own memory as its kept copy, unmarked. A tab beside
    another chat waits for the server's instead of starting from that."""
    tag = uuid.uuid4().hex[:6]
    parent, answer = new_chat(owui, "stub", "Chat Parent " + tag)
    say(owui, parent, answer, "Parent reply " + tag)
    side, msg = side_chat(owui, parent, "a side question " + tag)
    say(owui, side, msg, "Kept side reply " + tag)
    other, _ = new_chat(owui, "stub", "Chat Elsewhere " + tag)
    ctx = chrome(pw)
    try:
        page = sign_in(ctx, owui)
        page.set_viewport_size({"width": 1400, "height": 900})
        warm_kept(page, side)
        gate, _newest = reopened_behind(ctx, page, owui, side, other, tag)
        try:
            page.get_by_text("Kept side reply " + tag).first.wait_for(timeout=WAIT_MS)
            switch(page, parent)   # its panel is on the side chat
            # the tab beside has asked for the chat; the worker joins that to the read already held
            page.wait_for_function("(c) => window.ocPushKept.reading[c] > 0", arg=side, timeout=WAIT_MS)
            page.wait_for_timeout(NOTHING_SENT_S * 1000)   # the old copy would be there at once
            shot(page, "web-push-beside-not-old")
            assert page.get_by_text("Kept side reply " + tag).count() == 0
        finally:
            gate.release()
        page.get_by_text("Away reply " + tag).first.wait_for(timeout=WAIT_MS)
        assert page.evaluate("(c) => window.ocOldCopy(c)", side) is False
    finally:
        ctx.close()


def panel_waits(page, parent, side, gate):
    """To `parent`, whose tab beside asks the server for `side`: the page has the read on its way and `gate` holds it. The page alone
    is not enough: the worker checks the account first, and a gate let go before the read is there holds and redirects nothing."""
    switch(page, parent)
    page.wait_for_function("(c) => window.ocPushKept.reading[c] > 0", arg=side, timeout=WAIT_MS)
    until(page, "the read never came to the gate", lambda: gate.waiting)


@needs_chats
@pytest.mark.parametrize("then", ["stays silent", "goes offline", "answers late"])
def test_a_tab_beside_left_while_it_waits_shows_its_chat_when_opened_again(owui, pw, then):
    """ELI-733: Open WebUI drops a chat from its memory when it starts to load it and puts it back once it is shown. Left while the
    tab beside still waited for the server's copy, the chat was in neither, and nothing was shown on coming back."""
    tag = uuid.uuid4().hex[:6]
    ctx = chrome(pw)
    try:
        page = sign_in(ctx, owui)
        parent, side, first, _second = beside_changed_elsewhere(page, owui, tag)
        elsewhere = page.evaluate("() => location.pathname.split('/').pop()")   # a third chat
        gate = HeldRead(ctx, re.compile(rf"/api/v1/chats/{side}$"))
        for _ in range(2):   # there, away, and again before anything came
            panel_waits(page, parent, side, gate)
            switch(page, elsewhere)
        if then == "goes offline":
            ctx.set_offline(True)
        switch(page, parent)
        old = page.get_by_text("First reply " + tag)
        if then == "answers late":
            page.wait_for_function("(c) => window.ocPushKept.reading[c] > 0", arg=side, timeout=WAIT_MS)
            gate.release()
        else:
            old.first.wait_for(timeout=2 * SHOWN_SOON_MS)
            shot(page, "web-push-beside-again-" + then.replace(" ", "-"))
            ctx.set_offline(False)
            gate.release()
            if then == "goes offline":   # the server's copy comes at the next open
                switch(page, elsewhere)
                switch(page, parent)
        page.get_by_text("Third reply " + tag).first.wait_for(timeout=WAIT_MS)
        assert old.count() == 0
        assert history(owui, side)["messages"][first]["content"] == "Changed elsewhere " + tag
    finally:
        ctx.close()


# What reaches the page of each read of a chat, below the page script: the time of every piece, and whether the answer is over.
CHAT_PIECES = """(() => {
  const real = window.fetch, reads = window.__chatPieces = [];
  window.fetch = async function (input, init) {
    const res = await real.apply(this, arguments);
    const id = new URL(input?.url || input, location.href).pathname.match(/^\\/api\\/v1\\/chats\\/([^/]+)$/)?.[1];
    if (id && (init?.method || input?.method || "GET") === "GET" && res.body) {
      const read = {id, at: [], bytes: 0, over: false};
      reads.push(read);
      const from = res.clone().body.getReader();
      const next = () => from.read().then(({done, value}) => {
        if (done) { read.over = true; return; }
        read.at.push(performance.now());
        read.bytes += value.length;
        return next();
      });
      next().catch(() => { read.over = true; });
    }
    return res;
  };
})()"""


@needs_chats
@pytest.mark.parametrize("line", ["slow", "silent after a part"])
def test_a_tab_beside_waits_for_a_slow_line_and_not_for_a_silent_one(owui, pw, line):
    """ELI-733: the server's answer has begun. While pieces of it come it is waited for, however long the whole takes; silent for as
    long as a server that is taken for gone (oc-sw.js LIE_FI_MS), the chat in Open WebUI's memory is shown."""
    tag = uuid.uuid4().hex[:6]
    ctx = chrome(pw)
    ctx.add_init_script(CHAT_PIECES)
    try:
        page = sign_in(ctx, owui)
        parent, side, _first, _second = beside_changed_elsewhere(page, owui, tag)
        elsewhere = page.evaluate("() => location.pathname.split('/').pop()")
        old, new = page.get_by_text("First reply " + tag), page.get_by_text("Third reply " + tag)
        gate = HeldRead(ctx, re.compile(rf"/api/v1/chats/{side}$"))
        page.evaluate("() => { window.__chatPieces.length = 0; }")

        def came():
            """The reads of the chat that have an answer. Before anything is judged: it is the one that drips, and only that."""
            reads = [r for r in page.evaluate("() => window.__chatPieces") if r["id"] == side]
            assert len(reads) <= 1, f"harness: another read was answered: {reads}"
            return reads[0] if reads and reads[0]["at"] else None

        with dripping(owui, side, stops_after=3 if line != "slow" else None) as url:
            panel_waits(page, parent, side, gate)
            assert came() is None, "harness: answered before the line was let go"
            gate.release(url)
            until(page, "harness: no piece reached the page", came)
            if line == "slow":
                until(page, "harness: the line went silent", lambda: came()["over"] or came()["at"][-1] - came()["at"][0] > LIE_FI_MS)
                shown = old.count(), new.count()
                read = came()
                print("PIECES", line, [round(t - read["at"][0]) for t in read["at"]], "over:", read["over"])
                assert not read["over"], "harness: the line was not slow"
                assert max(b - a for a, b in itertools.pairwise(read["at"])) < LIE_FI_MS, "harness: silent in between"
                assert shown == (0, 0), "cut off while pieces came"
                new.first.wait_for(timeout=WAIT_MS)
                assert old.count() == 0
            else:
                page.wait_for_timeout(LIE_FI_MS)   # what the page may wait; here only to see the line silent for it
                read = came()
                print("PIECES", line, [round(t - read["at"][0]) for t in read["at"]], "over:", read["over"])
                assert not read["over"], "harness: the answer ended"
                assert new.count() == 0, "harness: the whole answer came"
                old.first.wait_for(timeout=SHOWN_SOON_MS)
                shot(page, "web-push-beside-silent-after-a-part")
        if line != "slow":   # the stopped answer has ended: the server's copy comes at the next open
            switch(page, elsewhere)
            switch(page, parent)
            new.first.wait_for(timeout=WAIT_MS)
            assert old.count() == 0
    finally:
        ctx.close()


def beside_changed_elsewhere(page, token, tag):
    """A chat this page has shown (it is in Open WebUI's memory, whole) was changed on another device since: its first reply, and
    a turn more. The page is on another chat; `parent` has the changed one in a tab of its panel. Returns (parent, the chat, its
    first reply's id, its second's)."""
    parent, answer = new_chat(token, "stub", "Chat Parent " + tag)
    say(token, parent, answer, "Parent reply " + tag)
    side, first = side_chat(token, parent, "a side question " + tag)
    say(token, side, first, "First reply " + tag)
    second = add_turn(token, side, "Second question " + tag, "Second reply " + tag)
    other, msg = new_chat(token, "stub", "Chat Elsewhere " + tag)
    say(token, other, msg, "Elsewhere reply " + tag)
    page.set_viewport_size({"width": 1400, "height": 900})
    warm_kept(page, side)
    # The parent too is in Open WebUI's memory: with no network and the cookie sign-in it could not be opened otherwise. Not by
    # warm(): that waits for the page's own box, and here the tab beside is the one on screen, the parent's chat and box behind it.
    switch(page, parent)
    page.locator("[id^='chat-panel-']").get_by_text("Second reply " + tag).filter(visible=True).first.wait_for(timeout=WAIT_MS)
    page.get_by_text("Parent reply " + tag).first.wait_for(state="attached", timeout=WAIT_MS)
    switch(page, side)
    page.get_by_text("Second reply " + tag).filter(visible=True).first.wait_for(timeout=WAIT_MS)
    page.wait_for_function("(c) => !window.ocPushKept.kept.includes(c) && !window.ocOldCopy(c)", arg=side, timeout=WAIT_MS)
    switch(page, other)
    page.get_by_text("Elsewhere reply " + tag).first.wait_for(timeout=WAIT_MS)
    say(token, side, first, "Changed elsewhere " + tag)
    add_turn(token, side, "Third question " + tag, "Third reply " + tag)
    return parent, side, first, second


def edit_reply(page, message, text):
    reply = page.locator(f"#message-{message}").last
    reply.hover()
    reply.locator("button[aria-label=Edit]").click(force=True)
    reply.locator("textarea").fill(text)
    page.locator("#confirm-edit-message-button").click()


@needs_chats
def test_an_edit_in_a_tab_beside_keeps_what_another_device_changed(owui, pw):
    """ELI-733: Open WebUI starts a tab beside from its memory and saves the whole chat it shows with an edit. Before the server's
    copy was in, that put the old chat back over another device's change."""
    tag = uuid.uuid4().hex[:6]
    ctx = chrome(pw)
    try:
        page = sign_in(ctx, owui)
        parent, side, first, second = beside_changed_elsewhere(page, owui, tag)
        gate = HeldRead(ctx, re.compile(rf"/api/v1/chats/{side}$"))
        try:
            switch(page, parent)
            page.wait_for_function("(c) => window.ocPushKept.reading[c] > 0", arg=side, timeout=WAIT_MS)
            # Less than the time after which a silent server counts as gone (oc-sw.js LIE_FI_MS); the old copy would be there at once.
            page.wait_for_timeout(BESIDE_HELD_MS)
            assert page.get_by_text("First reply " + tag).count() == 0, "the tab beside shows the memory's copy: an edit would save it"
        finally:
            gate.release()
        page.get_by_text("Third reply " + tag).first.wait_for(timeout=WAIT_MS)
        edit_reply(page, second, "Second edited " + tag)
        until(page, "the edit was not saved", lambda: "Second edited" in json.dumps(history(owui, side)))
        assert history(owui, side)["messages"][first]["content"] == "Changed elsewhere " + tag
        assert "Third reply " + tag in json.dumps(history(owui, side))
    finally:
        ctx.close()


BESIDE_HELD_MS = 2000


@needs_chats
@pytest.mark.parametrize("why", ["no network", "the read fails", "a silent server"])
def test_a_tab_beside_still_shows_its_chat_without_the_server(owui, pw, why):
    """ELI-733: waiting for the server's copy is only for a server that can be reached. Otherwise the chat in Open WebUI's memory is
    shown and stays. The server's comes in by itself when it can, after a time without a network at the next open; until then an
    edit is refused, and what another device changed is kept."""
    tag = uuid.uuid4().hex[:6]
    ctx = chrome(pw)
    try:
        page = sign_in(ctx, owui)
        parent, side, first, second = beside_changed_elsewhere(page, owui, tag)
        the_chat, gate = re.compile(rf"/api/v1/chats/{side}$"), None
        if why == "no network":
            ctx.set_offline(True)
        elif why == "the read fails":
            ctx.route(the_chat, lambda route: route.abort() if route.request.method == "GET" else route.continue_())
        else:
            gate = HeldRead(ctx, the_chat)
        switch(page, parent)
        page.get_by_text("First reply " + tag).first.wait_for(timeout=2 * SHOWN_SOON_MS if gate else SHOWN_SOON_MS)
        page.wait_for_timeout(NOTHING_SENT_S * 1000)
        shot(page, "web-push-beside-" + why.replace(" ", "-"))
        assert page.get_by_text("First reply " + tag).count(), "the refresh that got nothing took the chat away"
        if gate:
            gate.release()
        elif why == "no network":
            ctx.set_offline(False)
            page.wait_for_function("() => navigator.onLine", timeout=WAIT_MS)
            edit_reply(page, second, "Second edited " + tag)
            page.get_by_text("Not saved: this chat was still updating").first.wait_for(timeout=WAIT_MS)
            messages = history(owui, side)["messages"]
            assert (messages[first]["content"], messages[second]["content"]) == ("Changed elsewhere " + tag, "Second reply " + tag)
            switch(page, side)
            switch(page, parent)
        else:
            ctx.unroute(the_chat)
        page.get_by_text("Third reply " + tag).first.wait_for(timeout=WAIT_MS)
        assert page.get_by_text("First reply " + tag).count() == 0
    finally:
        ctx.close()


DRIPS, DRIP_S = 14, 0.5   # 7 s in all: longer than the page waits for a silent answer (oc-push.js SEND_STALL_MS), never silent that long


@contextlib.contextmanager
def dripping(token, chat, stops_after=None):
    """The server's answer to that chat's read, in DRIPS pieces, DRIP_S apart; with `stops_after` nothing more comes after so many."""
    body = json.dumps(api(f"/api/v1/chats/{chat}", token=token)).encode()
    over = threading.Event()

    class Drip(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            size = len(body) // DRIPS + 1
            try:
                for n in range(DRIPS):
                    if n == stops_after:
                        over.wait(WAIT_MS / 1000)
                        return
                    self.wfile.write(body[n * size:(n + 1) * size])
                    self.wfile.flush()
                    over.wait(DRIP_S)
            except OSError:
                pass   # the page went elsewhere

        def log_message(self, *a):
            pass
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Drip)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        yield f"http://127.0.0.1:{srv.server_address[1]}/api/v1/chats/{chat}"
    finally:
        over.set()
        srv.shutdown()


SPOKEN = "(text) => window.postMessage({type: 'input:prompt:submit', text}, location.origin)"   # Open WebUI sends it as a voice call does: the box stays empty


@needs_chats
@pytest.mark.parametrize("what", ["it goes", "the text is changed", "nothing more comes", "spoken, it goes", "spoken, nothing more comes"])
def test_a_message_held_on_a_slow_line(owui, pw, what):
    """ELI-364: a download that keeps coming is waited for, however long; the person can end the wait by changing the text; one that
    stops ends it, said. A spoken text is in no box: not sent, it is put into it."""
    tag = uuid.uuid4().hex[:6]
    text = "held " + tag
    with on_the_kept_copy(owui, pw, tag) as (_ctx, page, chat, _other, gate, newest), \
            dripping(owui, chat, stops_after=3 if "nothing more" in what else None) as url:
        page.locator(BOX).click()
        if "spoken" in what:
            page.evaluate(SPOKEN, text)
        else:
            page.keyboard.type(text)
            page.keyboard.press("Enter")
        began = time.time()
        gate.release(url)
        if "nothing more" in what:
            page.locator(NOTICE).get_by_text("Not sent").wait_for(timeout=WAIT_MS)
            assert time.time() - began > 5, "not before it was silent for 5 s"
            assert page.locator(BOX).inner_text().strip() == text and sent(owui, chat, text) == []
            return
        page.wait_for_timeout(5500)
        assert page.locator(UPDATING_PILL).count() == 1, "the line was not slow: this shows nothing"
        assert sent(owui, chat, text) == [] and page.locator(NOTICE).count() == 0
        if "spoken" not in what:
            assert page.locator(HELD_BUTTON).count() == 1
        if what == "the text is changed":
            page.keyboard.type(" more")
            page.locator(HELD_BUTTON).wait_for(state="detached", timeout=SHOWN_SOON_MS)
            current(page, tag)
            page.wait_for_timeout(DRAFT_RESTORE_WAIT_MS)
            assert page.locator(BOX).inner_text().strip() == text + " more"
            assert not [m for m in history(owui, chat)["messages"].values() if text in m.get("content", "")]
            return
        until(page, "the held message never went", lambda: sent(owui, chat, text))
        page.wait_for_timeout(DRAFT_RESTORE_WAIT_MS)
        mine = sent(owui, chat, text)
        assert len(mine) == 1 and mine[0]["parentId"] == newest, (mine, newest)
        assert page.locator(BOX).inner_text().strip() == ""


# A key pressed in the same moment as the server's copy comes on screen: just before the page script hears of it, or just after.
KEY_AT_THE_SWAP = """(after) => { const f = window.ocChatCurrent, key = () => document.execCommand('insertText', false, '!');
  window.ocChatCurrent = (id) => { window.ocChatCurrent = f; if (!after) key(); f(id); if (after) key(); }; }"""


@needs_chats
@pytest.mark.parametrize("after", [False, True], ids=["just before", "just after"])
def test_a_key_pressed_as_the_hold_ends_is_never_lost_and_nothing_goes_twice(owui, pw, after):
    tag = uuid.uuid4().hex[:6]
    text = "held " + tag
    with on_the_kept_copy(owui, pw, tag) as (_ctx, page, chat, _other, gate, _newest):
        page.locator(BOX).click()
        page.keyboard.type(text)
        page.keyboard.press("Enter")
        page.locator(HELD_BUTTON).wait_for(timeout=WAIT_MS)
        page.evaluate(KEY_AT_THE_SWAP, after)
        gate.release()
        current(page, tag)
        page.wait_for_timeout(DRAFT_RESTORE_WAIT_MS)
        went = [m["content"] for m in history(owui, chat)["messages"].values() if text in m.get("content", "") and m["role"] == "user"]
        box = page.locator(BOX).inner_text().strip()
        assert (went, box) in (([], text + "!"), ([text], "!"), ([text + "!"], "")), (went, box)


@needs_chats
def test_a_message_held_in_one_tab_goes_once_with_the_chat_open_in_another(owui, pw):
    tag = uuid.uuid4().hex[:6]
    text = "held " + tag
    with on_the_kept_copy(owui, pw, tag) as (ctx, page, chat, _other, gate, newest):
        page.locator(BOX).click()
        page.keyboard.type(text)
        second = ctx.new_page()
        second.goto(f"{BASE}/c/{chat}")
        second.locator(BOX).wait_for(timeout=WAIT_MS)
        page.bring_to_front()
        page.keyboard.press("Enter")
        page.locator(HELD_BUTTON).wait_for(timeout=WAIT_MS)
        gate.release()
        until(page, "the held message never went", lambda: sent(owui, chat, text))
        current(second, tag)
        page.wait_for_timeout(DRAFT_RESTORE_WAIT_MS)
        mine = sent(owui, chat, text)
        assert len(mine) == 1 and mine[0]["parentId"] == newest, (mine, newest)


@needs_offline
@needs_chats
def test_a_held_message_waits_in_the_outbox_when_the_network_goes(owui, pw):
    """ELI-364: the same way as one sent offline: it goes by itself, once, when the network is back."""
    tag = uuid.uuid4().hex[:6]
    text = "held " + tag
    with on_the_kept_copy(owui, pw, tag) as (ctx, page, chat, _other, gate, newest):
        page.locator(BOX).click()
        page.keyboard.type(text)
        page.keyboard.press("Enter")
        page.locator(HELD_BUTTON).wait_for(timeout=WAIT_MS)
        ctx.set_offline(True)
        page.locator(OUTBOX_ITEM).first.wait_for(timeout=WAIT_MS)
        assert page.locator(BOX).inner_text().strip() == "" and page.locator(HELD_BUTTON).count() == 0
        gate.release()
        ctx.set_offline(False)
        try:
            until(page, "the waiting message never went", lambda: sent(owui, chat, text))
        except AssertionError:
            print("where the text is:", page.evaluate(WHERE_IS_THE_TEXT), "| kept:", page.evaluate("() => JSON.stringify(window.ocPushKept)"))
            raise
        page.locator(OUTBOX_ITEM).first.wait_for(state="detached", timeout=WAIT_MS)
        mine = sent(owui, chat, text)
        assert len(mine) == 1 and mine[0]["parentId"] == newest, (mine, newest)


LAST_WORD = """() => Math.max(-1, ...[...(document.getElementById('messages-container')?.innerText || '').matchAll(/word(\\d+)/g)].map((m) => +m[1]))"""
MORE_WORDS = 4


@needs_chats
def test_a_running_reply_goes_on_streaming_after_a_switch_and_a_message_waits_for_its_end(owui, pw):
    """ELI-364: a reply that is really running. Left and come back to, it goes on word by word; Open WebUI's Stop is there with an empty
    box; a message sent meanwhile waits in Open WebUI's own queue, does not cut the reply short, and is answered after it."""
    tag = uuid.uuid4().hex[:6]
    chat, answer = new_chat(owui, "stream", "Chat Stream " + tag)
    say(owui, chat, answer, "Before " + tag)
    other, _ = new_chat(owui, "stub", "Chat Elsewhere " + tag)
    text = "meanwhile " + tag
    ctx = chrome(pw)
    try:
        page = sign_in(ctx, owui)
        warm_kept(page, chat)
        page.locator(BOX).click()
        page.keyboard.type("count " + tag)
        page.keyboard.press("Enter")
        page.wait_for_function(f"() => ({LAST_WORD})() >= {MORE_WORDS}", timeout=WAIT_MS)
        switch(page, other)
        page.locator(BOX).wait_for(timeout=WAIT_MS)
        switch(page, chat)
        page.wait_for_function(f"() => ({LAST_WORD})() >= 0", timeout=WAIT_MS)
        seen = page.evaluate(LAST_WORD)
        for step in range(1, 4):   # not all at once at its end: more and more
            page.wait_for_function(f"(n) => ({LAST_WORD})() >= n", arg=seen + step * MORE_WORDS, timeout=WAIT_MS)
            assert page.get_by_text("STREAM-END").count() == 0
        assert page.locator("#send-message-button").count() == 0, "Open WebUI's Stop is there while it runs"
        page.locator(BOX).click()
        page.keyboard.type(text)
        page.keyboard.press("Enter")
        page.wait_for_function("() => !document.getElementById('chat-input').innerText.trim()", timeout=SHOWN_SOON_MS)
        until(page, "the message never reached the server", lambda: sent(owui, chat, text))
        reply_id = sent(owui, chat, text)[0]["parentId"]
        page.wait_for_function(f"(n) => ({LAST_WORD})() >= n", arg=seen + 5 * MORE_WORDS, timeout=WAIT_MS)   # it does not cut the reply short
        until(page, "the reply never ended", lambda: "STREAM-END" in history(owui, chat)["messages"][reply_id]["content"])
        until(page, "the message was never answered", lambda: any(m["role"] == "assistant" and m["parentId"] == sent(owui, chat, text)[0]["id"]
                                                                  and m.get("content") for m in history(owui, chat)["messages"].values()))
        assert len(sent(owui, chat, text)) == 1
    finally:
        ctx.close()


@needs_offline
@needs_chats
def test_a_waiting_message_goes_once_from_the_servers_copy_never_from_the_kept_one(owui, pw):
    """ELI-364 with ELI-713: a message waits on the device, meanwhile the chat moved on elsewhere. Opened again with the network
    slow, the chat shows its kept copy, marked, and the message waits on. It goes once the server's copy is there, once, and
    hangs on the newest message."""
    tag = uuid.uuid4().hex[:6]
    chat, answer = new_chat(owui, "stub", "Chat Waits " + tag)
    say(owui, chat, answer, "Kept reply " + tag)
    text = "waiting " + tag
    ctx = chrome(pw)
    try:
        page = sign_in(ctx, owui)
        queued_offline(ctx, page, chat, text)
        ctx.new_page()   # Chrome ends with its last tab
        page.close()   # with the network still away: nothing of it can go from this page
        newest = add_turn(owui, chat, "Away question " + tag, "Away reply " + tag)
        gate, undo = slow_network(ctx, owui, chat)
        try:
            ctx.set_offline(False)
            page = ctx.new_page()
            page.goto(f"{BASE}/c/{chat}")
            page.get_by_text("Kept reply " + tag).first.wait_for(timeout=WAIT_MS)
            page.locator(UPDATING_PILL).wait_for(timeout=SHOWN_SOON_MS)
            page.locator(OUTBOX_ITEM).first.wait_for(timeout=WAIT_MS)
            for _ in range(3):   # what starts a send: nothing goes from the kept copy
                comes_to_the_front(page)
                page.wait_for_timeout(1000)
            assert page.locator(OUTBOX_ITEM).count() == 1 and text not in user_texts(owui, chat)
            gate.set()
            until(page, "the waiting message never went", lambda: text in user_texts(owui, chat))
            page.locator(OUTBOX_ITEM).first.wait_for(state="detached", timeout=WAIT_MS)
            sent = [m for m in history(owui, chat)["messages"].values() if m.get("content") == text]
            assert len(sent) == 1 and sent[0]["parentId"] == newest, (sent, newest)
        finally:
            gate.set()
            undo()
    finally:
        ctx.close()


@needs_chats
def test_a_check_that_fails_leaves_the_chat_marked_and_is_made_again(owui, pw):
    """ELI-364: the server answers the check with an error: the kept copy stays on screen and stays marked (Open WebUI alone would
    empty the chat and go home), past the mark's 8 s stop, with no reload. Looked at again with the server back, it is current."""
    tag = uuid.uuid4().hex[:6]
    chat, answer = new_chat(owui, "stub", "Chat Fail " + tag)
    say(owui, chat, answer, "Kept reply " + tag)
    other, _ = new_chat(owui, "stub", "Chat Elsewhere " + tag)
    ctx = chrome(pw)
    only_the_chat = re.compile(rf"/api/v1/chats/{chat}$")
    try:
        page = sign_in(ctx, owui)
        warm_kept(page, chat)
        page.goto(f"{BASE}/c/{other}")
        add_turn(owui, chat, "Away question " + tag, "Away reply " + tag)
        link = sidebar_link(page, chat)
        origin = page.evaluate(TIME_ORIGIN)
        down = lambda route: route.fulfill(status=502, body="{}", content_type="application/json")   # noqa: E731
        ctx.route(only_the_chat, down)
        link.click()
        page.get_by_text("Kept reply " + tag).first.wait_for(timeout=SHOWN_SOON_MS)
        page.wait_for_timeout(SWITCH_SETTLE_MS)
        assert page.locator(UPDATING_PILL).count() == 1 and page.get_by_text("Kept reply " + tag).count() >= 1
        ctx.unroute(only_the_chat, down)
        page.evaluate("() => document.dispatchEvent(new Event('visibilitychange'))")
        page.get_by_text("Away reply " + tag).first.wait_for(timeout=WAIT_MS)
        page.locator(UPDATING_PILL).wait_for(state="detached", timeout=WAIT_MS)
        assert page.evaluate(TIME_ORIGIN) == origin
    finally:
        ctx.close()


@needs_chats
def test_a_tab_left_open_never_shows_the_kept_chat_once_another_account_signed_in(owui, pw):
    """ELI-364: the account changes in another tab. The first tab still lists the first user's chats; opening one never draws
    its kept copy, not for a moment."""
    tag = uuid.uuid4().hex[:6]
    chat, answer = new_chat(owui, "stub", "Chat Private " + tag)
    say(owui, chat, answer, "Private reply " + tag)
    other, _ = new_chat(owui, "stub", "Chat Elsewhere " + tag)
    b_cred = {"name": "E2E C", "email": f"c-{uuid.uuid4().hex[:8]}@e2e.example.com", "password": "e2e-pass-c"}
    api("/api/v1/auths/signup", b_cred)
    ctx = chrome(pw)
    try:
        page = sign_in(ctx, owui)
        warm_kept(page, chat)
        page.goto(f"{BASE}/c/{other}")
        link = sidebar_link(page, chat)
        page.evaluate("""(t) => { window.__ocSeen = false; new MutationObserver(() => {
            if ((document.body?.innerText || '').includes(t)) window.__ocSeen = true; })
            .observe(document.documentElement, {childList: true, subtree: true, characterData: true}); }""", "Private reply " + tag)
        tab = ctx.new_page()
        tab.goto(BASE + "/oc-sw.js")   # a page of the site that is not the app
        signed = tab.evaluate("""async (cred) => { await fetch('/api/v1/auths/signout', {method: 'POST'});
            return (await fetch('/api/v1/auths/signin', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(cred)})).status; }""",
            {"email": b_cred["email"], "password": b_cred["password"]})
        assert signed == 200
        if page.url.endswith(other):   # Open WebUI may have left by itself
            with ctx.expect_event("response", lambda r: r.url.endswith("/api/v1/chats/" + chat), timeout=WAIT_MS) as got:
                link.click()
            assert got.value.status != 200, got.value.status
            page.wait_for_timeout(2000)
            assert page.evaluate("() => window.__ocSeen ?? false") is False
        assert page.get_by_text("Private reply " + tag).count() == 0
    finally:
        ctx.close()


LOOP_WATCH_S = 30   # long enough for three of the loop's reloads (about 9 s each)
SETTLE_S = 3   # seconds after the reload for its page to be drawn
SWITCHES = 6   # A to B and back, this many times, each click as the last one's chat starts to load
LOAD_COUNT_SETTLE_MS = 9000   # longer than one more hard stop (8 s)
SWITCH_SETTLE_MS = 12000   # Open WebUI may never read the network copy: the page ends the mark at its 8 s hard stop (and loads that copy)


@needs_chats
def test_switching_fast_between_two_kept_chats_never_leaves_updating_on_screen(owui, pw):
    """ELI-561 (Open WebUI 0.13.5): A to B to A a few times, quickly. Each open is answered from the kept copy and
    marks the chat updating until Open WebUI reads the network's copy; a read cut by the next switch never gets
    its body read, and the chat the user ends on stayed on "Updating…" with the box locked for good."""
    token = owui
    ctx = chrome(pw)
    sign_in(ctx, token)
    page = ctx.pages[0] if ctx.pages else ctx.new_page()
    a, a_msg = new_chat(token, "stub", "Chat Switch A")
    b, b_msg = new_chat(token, "stub", "Chat Switch B")
    for chat, msg in ((a, a_msg), (b, b_msg)):
        reply(token, "stub", chat, msg)
        wait_done(token, chat, msg)
    warm_kept(page, a)
    warm_kept(page, b)
    page.goto(f"{BASE}/c/{a}")
    sidebar_link(page, b)
    sidebar_link(page, a)
    go = "(c) => document.querySelector(`a[href=\"/c/${c}\"]`).click()"
    # A slow network, as on a phone: the switches cut reads that are still waiting, and the network answers
    # only after the last one (the gate stays routed to the end: the worker's own reads go through it too).
    loads, stop_loads = page_loads(page)
    gate, undo = slow_network(ctx, token, a)
    try:
        for _ in range(SWITCHES):
            page.evaluate(go, b)
            page.evaluate(go, a)
        page.wait_for_function("(c) => location.pathname === '/c/' + c", arg=a, timeout=WAIT_MS)
        gate.set()
        try:
            page.locator(UPDATING_PILL).wait_for(state="detached", timeout=SWITCH_SETTLE_MS)
            page.locator("#chat-input").wait_for(timeout=WAIT_MS)   # the load the hard stop made, drawn
            page.wait_for_function("() => !document.getElementById('chat-input')?.closest('form')?.inert", timeout=SWITCH_SETTLE_MS)
            page.wait_for_timeout(LOAD_COUNT_SETTLE_MS)   # a loop of reloads would show here
            assert len(loads) <= 1, f"the hard stop loads the page at most once, not in a loop: {loads}"
        except Exception:
            print(sw_diagnostics(page), "\nupdating pill:", page.locator(UPDATING_PILL).count(), "| path:", page.evaluate("() => location.pathname"),
                  "| loads since the switches:", loads,
                  "| fresh marker:", page.evaluate("() => sessionStorage.getItem('ocReloadedForFreshChat')"),
                  "| kept state:", page.evaluate("() => JSON.stringify(window.ocPushKept)"))
            raise
    finally:
        undo()
        stop_loads()
        ctx.close()


FOLDER_PAD = "lorem ipsum dolor sit amet " * 4000   # about 100 KB a message


def long_chat(token, title, messages=12):
    """A saved chat of about 1.2 MB: a long one, as the chat that looped for Eliav."""
    chat, a = new_chat(token, "stub", title)
    hist = api(f"/api/v1/chats/{chat}", token=token)["chat"]["history"]
    last = a
    for i in range(messages):
        u, m = str(uuid.uuid4()), str(uuid.uuid4())
        hist["messages"][last]["childrenIds"] = [u]
        hist["messages"][u] = {"id": u, "role": "user", "content": f"q{i} " + FOLDER_PAD, "parentId": last, "childrenIds": [m]}
        hist["messages"][m] = {"id": m, "role": "assistant", "content": f"a{i} " + FOLDER_PAD, "parentId": u, "childrenIds": [], "model": "stub", "done": True}
        last = m
    hist["currentId"] = last
    api(f"/api/v1/chats/{chat}", {"chat": {"history": hist, "messages": list(hist["messages"].values())}}, token)
    return chat


@needs_chats
def test_a_folders_tab_view_reloads_into_a_chats_fresh_copy_once_and_does_not_loop(owui, pw):
    """ELI-570 (Open WebUI 0.13.5, desktop): a chat in a folder opens as a tab of the folder, and on every load the app goes to
    another page and back to the chat (the URL is "/" for a moment). The page script took that for a new open of the chat, so the
    first read after its own reload was answered from the kept copy again, "Updating…" came back, and the 8 s stop reloaded again,
    about every 9 s for good. Once: the one reload for the fresh copy; afterwards no mark, no more loads."""
    token = owui
    fid = make_folder(token, "Folder " + uuid.uuid4().hex[:6])["id"]
    a, b = long_chat(token, "Chat Tab A"), long_chat(token, "Chat Tab B")
    for c in (a, b):
        api(f"/api/v1/chats/{c}/folder", {"folder_id": fid}, token)
    tabs = [{"id": "main-chat", "kind": "chat", "label": "Folder"},
            {"id": "chat:" + str(uuid.uuid4()), "kind": "chat", "label": "A", "href": f"/c/{a}", "chatId": a},
            {"id": "chat:" + str(uuid.uuid4()), "kind": "chat", "label": "B", "href": f"/c/{b}", "chatId": b}]
    api(f"/api/v1/folders/{fid}/view", {"revision": 0, "state": {"schemaVersion": 1, "selectedMachineId": None, "panels": {
        "tabs": tabs, "activeId": tabs[1]["id"], "history": ["main-chat", tabs[2]["id"]],
        "groups": [{"id": "default", "tabIds": [x["id"] for x in tabs], "activeId": tabs[1]["id"]}],
        "activeGroupId": "default", "layout": {"type": "group", "groupId": "default"}}}}, token)
    ctx = pw.chromium.launch_persistent_context(
        profiles.new_profile(), executable_path=CHROME, headless=False, args=["--no-sandbox"],
        viewport={"width": 1440, "height": 900},   # a desktop: a phone shows one chat at a time, with no tabs
        ignore_default_args=["--disable-background-networking", "--disable-component-update", "--disable-sync"])
    ctx.set_default_navigation_timeout(WAIT_MS)
    ctx.add_init_script(PAGE_READS)
    sign_in(ctx, token)
    for page in ctx.pages:
        trace(page)
    ctx.on("page", trace)
    trace_workers(ctx)
    page = ctx.pages[0] if ctx.pages else ctx.new_page()
    loads, stop_loads = page_loads(page)
    try:
        # The chat opened before and kept (warm() waits for the main message box, which this view hides).
        page.goto(f"{BASE}/c/{a}")
        controlled(page)
        page.reload()
        page.wait_for_function("() => [...document.querySelectorAll('[role=textbox]')].some((e) => e.checkVisibility())", timeout=WAIT_MS)
        for path in (f"/api/v1/chats/{a}",):
            settled(page, """(p) => caches.keys().then(async (ks) => {
                for (const k of ks.filter((k) => k.startsWith('oc-api-')))
                    if (await (await caches.open(k)).match(location.origin + p)) return true;
                return false; })""", path)
        # The chat got a message while it was away: the kept copy may differ from the network's, so the page may load the network's
        # (ELI-584: an unchanged chat ends its mark with no reload at all).
        say(token, a, api(f"/api/v1/chats/{a}", token=token)["chat"]["history"]["currentId"], "changed while away")
        n0 = len(loads)
        page.goto(f"{BASE}/c/{a}")
        seen = []
        for second in range(LOOP_WATCH_S):
            page.wait_for_timeout(1000)
            try:
                marked = page.evaluate("() => !!document.getElementById('oc-updating')")
            except Exception:   # a load in progress
                continue
            seen.append((second, len(loads) - n0, marked))
        assert len(loads) - n0 <= 2, f"reload loop: {len(loads) - n0} loads in {LOOP_WATCH_S} s: {seen}"
        # After the one reload the chat is the network's copy: never marked again (the kept copy answered again was the loop).
        # ELI-584: the page loads the network's copy only when it differs from what is on screen: one load when the copy
        # kept already had the message (the worker's own read can have kept the new one first), two when it had not.
        # What the page shows is the network's copy either way: the message that came in while away is on screen.
        assert page.get_by_text("changed while away").first.is_visible(), f"the chat is not on the network's copy: {seen}"
        settled_after = [marked for second, _, marked in seen if second >= SETTLE_S]
        assert len(loads) - n0 in (1, 2) and not any(settled_after), f"marked again after its reload: {seen}"
    finally:
        stop_loads()


def folder_with_tabs(token, titles, active=0):
    """A folder holding long-ish chats, opened as the folder's chat tabs (a desktop's tabs view); returns (folder, [chat ids]).
    The chat's own view state is the folder's: Open WebUI 0.13.5 opens a chat in a folder as one of its tabs."""
    fid = make_folder(token, "Folder " + uuid.uuid4().hex[:6])["id"]
    chats = [new_chat(token, "stub", title)[0] for title in titles]
    for c in chats:
        api(f"/api/v1/chats/{c}/folder", {"folder_id": fid}, token)
    tabs = [{"id": "main-chat", "kind": "chat", "label": "Folder"}] + [
        {"id": "chat:" + str(uuid.uuid4()), "kind": "chat", "label": t, "href": f"/c/{c}", "chatId": c} for t, c in zip(titles, chats)]
    api(f"/api/v1/folders/{fid}/view", {"revision": 0, "state": {"schemaVersion": 1, "selectedMachineId": None, "panels": {
        "tabs": tabs, "activeId": tabs[1 + active]["id"], "history": ["main-chat"],
        "groups": [{"id": "default", "tabIds": [x["id"] for x in tabs], "activeId": tabs[1 + active]["id"]}],
        "activeGroupId": "default", "layout": {"type": "group", "groupId": "default"}}}}, token)
    return fid, chats


# ELI-628: the bell opened by reading the whole chat (c9dc45f0: 8.7 MB gzip, 27.9 MB JSON) only to learn its folder. What a
# click may download is bounded; the page's fetches are logged here (url, bytes sent, bytes of the answer the page gets).
MAX_CLICK_BYTES = 50 * 1024
BIG_CHAT_BYTES = 4 * 1024 * 1024
PHONE_DOWN_BYTES_S = 4_000_000 // 8   # 4 Mb/s
NET_LOG = """(() => { if (window.ocE2eNet) return; const log = [], f = window.fetch;
    window.ocE2eNet = {log, pending: 0};
    window.fetch = function (input, init) {
        const url = new URL(typeof input === 'string' ? input : input.url, location.href);
        const e = {path: url.pathname + url.search, sent: init && typeof init.body === 'string' ? init.body.length : 0, bytes: null};
        log.push(e); window.ocE2eNet.pending++;
        const p = f.apply(this, arguments);
        p.then(async (r) => {
            try { const rd = r.clone().body?.getReader(); let n = 0;
                  while (rd) { const {done, value} = await rd.read(); if (done) break; n += value.length; } e.bytes = n; }
            catch (_) {} finally { window.ocE2eNet.pending--; } }, () => { window.ocE2eNet.pending--; });
        return p; };
})()"""


def signed_in_phone(pw, token):
    """A phone-sized Chrome of its own, signed in, with notifications allowed and turned on (with the cookie sign-in a load
    never subscribes by itself), so the bell is drawn."""
    ctx = chrome(pw)
    page = sign_in(ctx, token)
    ctx.grant_permissions(["notifications"], origin=BASE)
    page.goto(BASE + "/")
    ready(page)
    enable_here(page)
    return ctx, page


def big_chat(token, model, title, size=BIG_CHAT_BYTES, per=40_000):
    """A saved chat of `size` bytes in many messages (a chat that has been going on for months): a single huge message would
    stall the page's markdown rendering, which is not what a long chat is."""
    text = ("lorem ipsum dolor sit amet " * (per // 27 + 1))[:per]
    msgs, prev, last = {}, None, None
    for _ in range(max(1, size // (2 * per))):
        u, a = str(uuid.uuid4()), str(uuid.uuid4())
        msgs[u] = {"id": u, "role": "user", "content": "hi " + text[:per // 10], "parentId": prev, "childrenIds": [a]}
        msgs[a] = {"id": a, "role": "assistant", "content": text, "parentId": u, "childrenIds": [], "model": model, "done": True}
        if prev:
            msgs[prev]["childrenIds"] = [u]
        prev = last = a
    return api("/api/v1/chats/new", {"chat": {"title": title, "models": [model], "history": {"messages": msgs, "currentId": last},
                                              "messages": list(msgs.values())}}, token)["id"]


def test_the_bell_opens_at_once_without_reading_the_chat(owui, pw):
    """ELI-628: the bell's click read the whole chat (GET /api/v1/chats/<id>, fresh) to learn its folder before the menu
    opened: seconds on a phone for a long chat. The folder is the one known from when the chat opened; the click
    downloads nothing of the chat, and its folder mute is checked when it is chosen (next test)."""
    token = owui
    ctx, page = signed_in_phone(pw, token)
    folder_name = "Light Bell " + uuid.uuid4().hex[:4]
    folder = make_folder(token, folder_name)["id"]
    chat = big_chat(token, "stub", "Long chat")
    api(f"/api/v1/chats/{chat}/folder", {"folder_id": folder}, token)
    ctx.add_init_script(NET_LOG)
    cdp = None
    try:
        page.goto(BASE + "/")   # subscribed first, on a light page: the long chat is then only what is read
        assert device_on(page)
        page.goto(f"{BASE}/c/{chat}")
        assert device_on(page)
        bell = page.locator("#oc-push-bell")
        bell.wait_for(timeout=WAIT_MS)
        page.wait_for_function("() => window.ocE2eNet && window.ocE2eNet.pending === 0", timeout=WAIT_MS)
        cdp = ctx.new_cdp_session(page)
        cdp.send("Network.enable")
        cdp.send("Network.emulateNetworkConditions", {"offline": False, "latency": 150, "downloadThroughput": PHONE_DOWN_BYTES_S,
                                                      "uploadThroughput": PHONE_DOWN_BYTES_S})
        page.evaluate("() => { window.ocE2eNet.log.length = 0; }")
        bell.click()
        page.locator("#oc-push-mute-menu").wait_for(timeout=WAIT_MS)
        page.wait_for_function("() => window.ocE2eNet.pending === 0", timeout=WAIT_MS)
        log = page.evaluate("() => window.ocE2eNet.log")
        assert not [e for e in log if e["path"].split("?")[0] == f"/api/v1/chats/{chat}"], log
        assert [e for e in log if e["sent"] > MAX_CLICK_BYTES or (e["bytes"] or 0) > MAX_CLICK_BYTES] == [], log
        # The folder is there to mute, from what was known when the chat opened.
        assert page.get_by_role("menuitem", name=re.compile("^Mute folder")).count() == len(MUTE_FOR_LABELS)
        assert folder_name in page.locator("#oc-push-mute-menu").inner_text()
    finally:
        put_state(token, {"mutes": "{}", "folder_mutes": "{}"})
        api(f"/api/v1/chats/{chat}", token=token, method="DELETE")
        ctx.close()


@pytest.mark.xfail(strict=True, reason='ELI-713: our menu item still needs the login token Open WebUI 0.14.2 took out of the page; a further PR')
def test_the_sidebar_chat_menu_finds_the_folder_without_reading_a_chat_not_opened_here(owui, pw):
    """ELI-628 (W8's follow-up): the chat's ⋯ in the sidebar awaited the chat itself (megabytes for a long one) for its folder
    before its items were drawn. They are drawn at once now; the folder is found in the folders' chat lists, and the item
    then says the chat's folder is muted. The long chat is never read."""
    token = owui
    ctx, page = signed_in_phone(pw, token)
    page.set_viewport_size({"width": 1280, "height": 844})
    folder = make_folder(token, "Light Sidebar " + uuid.uuid4().hex[:4])["id"]
    chat = big_chat(token, "stub", "Long sidebar chat")
    api(f"/api/v1/chats/{chat}/folder", {"folder_id": folder}, token)
    put_state(token, {"folder_mutes": json.dumps({folder: 0})})
    ctx.add_init_script(NET_LOG)
    try:
        page.goto(BASE + "/")
        assert device_on(page)
        page.locator("#chat-input").wait_for(timeout=WAIT_MS)
        if page.locator("#sidebar-open-button").is_visible():
            page.locator("#sidebar-open-button").click()
        row = page.locator(f"#folder-{folder}-button")
        if not row.is_visible():
            page.get_by_text("Folders", exact=True).first.click()
        row.wait_for(timeout=WAIT_MS)
        if not page.locator(f'#sidebar a[href="/c/{chat}"]').is_visible():
            row.locator("button[aria-expanded]").first.click()
        page.locator(f'#sidebar a[href="/c/{chat}"]').wait_for(timeout=WAIT_MS)
        page.wait_for_function("() => window.ocE2eNet && window.ocE2eNet.pending === 0", timeout=WAIT_MS)
        page.evaluate("() => { window.ocE2eNet.log.length = 0; }")
        menu = native_menu(page, CHAT_TRIGGER, chat)
        menu.locator("[data-oc-push-item=mute]").wait_for(timeout=WAIT_MS)
        page.wait_for_function("""() => (document.querySelector('[role=menu] [data-oc-push-item=mute]')?.innerText || '')
                                       .trim().startsWith('Muted')""", timeout=WAIT_MS)
        page.wait_for_function("() => window.ocE2eNet.pending === 0", timeout=WAIT_MS)
        log = page.evaluate("() => window.ocE2eNet.log")
        assert not [e for e in log if e["path"].split("?")[0] == f"/api/v1/chats/{chat}"], log
        assert [e for e in log if e["sent"] > MAX_CLICK_BYTES or (e["bytes"] or 0) > MAX_CLICK_BYTES] == [], log
        assert [e for e in log if "/folder/" + folder + "/list" in e["path"]], log   # found in the folder's chat list
    finally:
        put_state(token, {"mutes": "{}", "folder_mutes": "{}"})
        api(f"/api/v1/chats/{chat}", token=token, method="DELETE")
        ctx.close()


def test_the_draft_check_does_not_read_a_long_chat(owui, pw):
    """ELI-628 (W8's follow-up): the check that drops the copy of a draft whose chat is gone read every chat that has a copy,
    whole. It asks the chat's pinned flag (a few bytes), and the chat itself only when that answers 'not there'."""
    token = owui
    ctx, page = signed_in_phone(pw, token)
    chat = big_chat(token, "stub", "Long draft chat")
    ctx.add_init_script(NET_LOG)
    try:
        warm(page, chat)
        type_draft(page, chat, "a draft in a long chat")
        assert page.evaluate(COPY_OF, chat)
        page.goto(BASE + "/")   # a load: the check runs
        page.wait_for_function(f"() => window.ocE2eNet.log.some((e) => e.path.startsWith('/api/v1/chats/{chat}'))", timeout=WAIT_MS)
        page.wait_for_function("() => window.ocE2eNet.pending === 0", timeout=WAIT_MS)
        log = page.evaluate("() => window.ocE2eNet.log")
        assert not [e for e in log if e["path"].split("?")[0] == f"/api/v1/chats/{chat}"], log
        assert [e for e in log if e["path"] == f"/api/v1/chats/{chat}/pinned"], log   # asked its pinned flag instead
        assert page.evaluate(COPY_OF, chat), "the copy of a chat that exists was dropped"
    finally:
        api(f"/api/v1/chats/{chat}", token=token, method="DELETE")
        ctx.close()


MUTE_FOR_LABELS = ("for 1 hour", "for 8 hours", "always")   # oc-push.js MUTE_FOR


def test_a_folder_mute_is_checked_against_the_chats_folder_when_it_is_chosen(owui, pw):
    """ELI-628: the bell names the folder known from when the chat opened; the chat can have been moved since (another device).
    Choosing a folder mute checks that first, from the folder's chat list: a chat that left the folder mutes nothing
    and the next menu names the folder it is in now."""
    token = owui
    ctx, page = signed_in_phone(pw, token)
    old_name, new_name = "Old " + uuid.uuid4().hex[:4], "New " + uuid.uuid4().hex[:4]
    old, new = make_folder(token, old_name)["id"], make_folder(token, new_name)["id"]
    chat, _ = new_chat(token, "stub", "Moved chat")
    api(f"/api/v1/chats/{chat}/folder", {"folder_id": old}, token)
    try:
        page.goto(f"{BASE}/c/{chat}")
        assert device_on(page)
        bell = page.locator("#oc-push-bell")
        bell.wait_for(timeout=WAIT_MS)
        bell.click()
        menu = page.locator("#oc-push-mute-menu")
        menu.wait_for(timeout=WAIT_MS)
        assert old_name in menu.inner_text()
        page.keyboard.press("Escape")
        # Another device moves the chat.
        api(f"/api/v1/chats/{chat}/folder", {"folder_id": new}, token)
        bell.click()
        menu.wait_for(timeout=WAIT_MS)
        assert old_name in menu.inner_text(), "the click does not read the chat: the folder is the one known"
        page.get_by_role("menuitem", name="Mute folder always").click()
        page.locator("#oc-push-notice").wait_for(timeout=WAIT_MS)
        assert "another folder" in page.locator("#oc-push-notice").inner_text()
        assert json.loads(state(token).get("folder_mutes") or "{}") == {}, "nothing was muted"
        bell.click()
        menu.wait_for(timeout=WAIT_MS)
        assert new_name in menu.inner_text() and old_name not in menu.inner_text()
        page.get_by_role("menuitem", name="Mute folder always").click()
        page.wait_for_function("(t) => document.getElementById('oc-push-bell')?.title === t", arg=f"Muted (folder {new_name})", timeout=WAIT_MS)
    finally:
        put_state(token, {"mutes": "{}", "folder_mutes": "{}"})
        ctx.close()


def test_the_bell_is_in_a_folders_chat_tab_for_that_tabs_chat(owui, pw):
    """ELI-571 (Open WebUI 0.13.5, desktop): an embedded chat (a chat tab of a folder) draws its menu button without
    #chat-context-menu-button, the bell's old anchor, so Eliav's folder view had no bell. It anchors on the tab chip's structure now,
    and is for the chat of the tab on screen (the URL's chat is not it)."""
    token = owui
    fid, (a, b) = folder_with_tabs(token, ["Bell Tab A", "Bell Tab B"])
    ctx = pw.chromium.launch_persistent_context(
        profiles.new_profile(), executable_path=CHROME, headless=False, args=["--no-sandbox"],
        viewport={"width": 1440, "height": 900},
        ignore_default_args=["--disable-background-networking", "--disable-component-update", "--disable-sync"])
    ctx.set_default_navigation_timeout(WAIT_MS)
    sign_in(ctx, token)
    ctx.grant_permissions(["notifications"], origin=BASE)
    page = ctx.pages[0] if ctx.pages else ctx.new_page()
    try:
        page.goto(f"{BASE}/c/{a}")
        ready(page)
        enable_here(page)
        assert device_on(page)
        bell = page.locator("#oc-push-bell")
        bell.wait_for(timeout=WAIT_MS)
        assert bell.get_attribute("data-chat") == a, "the bell is for the chat of the tab on screen"
        assert bell.evaluate("(b) => !!b.closest('.panel-tab[data-panel-tab^=\"chat:\"]')"), "in the tab's chip"
        bell.click()
        page.get_by_role("menuitem", name="Mute always").click()
        page.wait_for_function("() => document.getElementById('oc-push-bell')?.title === 'Muted'", timeout=WAIT_MS)
        assert json.loads(state(token)["mutes"]).get(a) == 0 and b not in json.loads(state(token)["mutes"])
        # Another tab: the bell follows it, and shows that chat's own state.
        page.locator('[role=tab][title="Bell Tab B"]').click()
        page.wait_for_function(f"() => document.getElementById('oc-push-bell')?.dataset.chat === {json.dumps(b)}", timeout=WAIT_MS)
        assert page.locator("#oc-push-bell").get_attribute("title") == "Notifications on"
        # The chip's structure not found (its menu trigger gone): no bell, never the URL's chat's in a tab.
        page.locator('[role=tab][title="Bell Tab B"]').click()
        page.wait_for_function(f"() => document.getElementById('oc-push-bell')?.dataset.chat === {json.dumps(b)}", timeout=WAIT_MS)
        page.evaluate("() => document.querySelectorAll('[data-panel-tab^=\"chat:\"] button[aria-haspopup]').forEach((x) => x.removeAttribute('aria-haspopup'))")
        # The bell looks again when Open WebUI redraws (an attribute alone is no redraw): a draw of its own, as it does all the time.
        page.evaluate("() => { const d = document.createElement('div'); document.body.appendChild(d); d.remove(); }")
        page.wait_for_function("() => !document.getElementById('oc-push-bell')", timeout=WAIT_MS)
        # The folder's own tab is no chat: no bell there.
        page.locator('[role=tab][id="chat-panel-main-chat"]').click()
        page.wait_for_function("() => !document.getElementById('oc-push-bell')", timeout=WAIT_MS)
    finally:
        put_state(token, {"mutes": "{}"})
        ctx.close()



@needs_chats
def test_an_unsent_reply_waiting_for_a_kept_chat_stays_if_the_page_goes_elsewhere(owui, pw):
    """A reply that could not be sent waits for the message box of its chat (not drawn while the
    chat's read waits for a slow network). The page goes to another chat meanwhile: the reply is not put in
    that chat's box, and it stays kept on the device."""
    tag = uuid.uuid4().hex[:6]
    chat, _ = new_chat(owui, "stub", "Chat Unsent " + tag)
    api(f"/api/v1/chats/{chat}", {"chat": {"models": ["no-such-model"]}}, owui)
    other, _ = new_chat(owui, "stub", "Chat Elsewhere " + tag)
    ctx = chrome(pw)
    sign_in(ctx, owui)
    ctx.add_cookies([{"name": "token", "value": owui, "url": BASE}])
    try:
        page = ctx.pages[0] if ctx.pages else ctx.new_page()
        warm_kept(page, chat)
        page.goto(f"{BASE}/c/{other}")
        page.locator("#chat-input").wait_for(timeout=WAIT_MS)
        gate, undo = slow_network(ctx, owui, chat)
        try:
            text = "unsent " + tag
            tap(page, "reply", {"chat_id": chat, "url": f"/c/{chat}", "fn": "web_push"}, text)
            page.wait_for_function("(c) => location.pathname === '/c/' + c", arg=chat, timeout=WAIT_MS)
            # The server's copy is held at the gate: no box that takes text yet, the reply waits for it.
            page.wait_for_function("(c) => window.ocPushKept?.replies.includes(c)", arg=chat, timeout=WAIT_MS)
            tap(page, "", {"chat_id": other, "url": f"/c/{other}"})   # elsewhere, in the app
            page.wait_for_function("(c) => location.pathname === '/c/' + c", arg=other, timeout=WAIT_MS)
            page.wait_for_function("() => !!window.ocPushReply", timeout=WAIT_MS)
            assert page.evaluate("() => window.ocPushReply.put") is False
            # Not in the other chat's box (the network slow, it may not be drawn yet: then no box at all).
            assert text not in page.evaluate("() => document.querySelector('#chat-input')?.innerText ?? ''")
            assert page.evaluate("(c) => caches.open('oc-push-drafts').then((d) => d.match('/oc-push/draft/' + c)).then((r) => !!r)", chat)
        finally:
            undo()
    finally:
        ctx.close()


@needs_offline
def test_a_sign_out_drops_the_kept_chats(owui, pw):
    """Open WebUI's sign-out (POST /api/v1/auths/signout): nothing of the user's reads stays."""
    cred = {"name": "E2E Out", "email": f"out-{uuid.uuid4().hex[:8]}@e2e.example.com", "password": "e2e-pass-out"}
    token = api("/api/v1/auths/signup", cred)["token"]
    api("/api/v1/users/user/settings/update", {"ui": {"showChangelog": False}}, token)
    chat, _ = new_chat(token, "stub", "Chat Signed Out")
    ctx = chrome(pw)
    sign_in(ctx, token)
    try:
        page = ctx.pages[0] if ctx.pages else ctx.new_page()
        warm_kept(page, chat)
        page.evaluate("() => fetch('/api/v1/auths/signout', {method: 'POST', credentials: 'include'}).then((r) => r.text())")
        settled(page, "() => caches.keys().then((ks) => !ks.some((k) => k.startsWith('oc-api-')))")
    finally:
        ctx.close()


@needs_chats
def test_a_sign_out_drops_the_draft_copies(owui, pw):
    """The same sign-out: no copy of a draft stays on the device."""
    chat, _ = new_chat(owui, "stub", "Chat Draft Signed Out")
    ctx = chrome(pw)
    page = sign_in(ctx, owui)
    try:
        warm_kept(page, chat)
        type_draft(page, chat, "a draft before the sign-out")
        assert page.evaluate(DRAFT_COPIES), "the draft has no copy that outlives the tab"
        page.evaluate("() => fetch('/api/v1/auths/signout', {method: 'POST', credentials: 'include'}).then((r) => r.text())")
        settled(page, f"() => ({DRAFT_COPIES})().length === 0")
    finally:
        ctx.close()


def worker_offline(value):
    """The stack Worker's OFFLINE var, the Worker restarted with it (stack.sh offline)."""
    note("worker", f"OFFLINE={value}: restarting")
    try:
        subprocess.run(["bash", os.path.join(HERE, "stack.sh"), "offline", os.environ["E2E_RUN"], value],
                       check=True, capture_output=True, timeout=WAIT_MS / 1000)
    except subprocess.CalledProcessError as e:
        # Why the restart failed: the script's own words and the Worker's log.
        print("stack.sh offline:", e.stderr.decode(errors="replace"), e.stdout.decode(errors="replace"))
        print("wrangler.log:", open(os.path.join(os.environ["E2E_RUN"], "wrangler.log")).read()[-DIAG_CHARS:])
        raise
    note("worker", f"OFFLINE={value}: up")
    assert f'OFFLINE_SETTING = "{value}"' in urllib.request.urlopen(BASE + "/oc-sw.js", timeout=30).read().decode()



HOLD_FETCH = "/oc-e2e-hold-fetch"   # e2e/sw_inflight.js: a fetch the worker answers only on 'oc-e2e-fetch-go'
HOLD_WAIT = "/oc-e2e-hold-wait"     # e2e/sw_inflight.js: answered at once, the event kept open (waitUntil) until go


def old_worker_busy(owui, pw, hold):
    """A new worker installed while the old one is still busy with an event (skipWaiting already
    called in its install) must take over as soon as that event ends, with the page still open:
    nothing else comes to let it in. The event is a fetch the old worker answers late (HOLD_FETCH,
    respondWith held) or answers at once and keeps open (HOLD_WAIT, waitUntil held), both in
    e2e/sw_inflight.js; released once the new worker is installed. (A request the worker lets go to
    the network does not hold the new one at all: it activates while that request is on its way.)"""
    ctx = chrome(pw)
    ctx.add_init_script(PAGE_READS)
    status = {}
    try:
        page = ctx.pages[0] if ctx.pages else ctx.new_page()
        tab = ctx.new_page()   # Chrome's account of the workers (CDP), beside the page
        cdp = ctx.new_cdp_session(tab)
        cdp.on("ServiceWorker.workerVersionUpdated", lambda ev: status.update(
            {v["versionId"]: v["status"] for v in ev["versions"]}))
        cdp.send("ServiceWorker.enable")
        def until(state, past=()):
            # Waits for state; fails at once when the new worker is already past it, with what was seen.
            end = time.time() + WAIT_MS / 1000
            while time.time() < end and not state() and status.get(NEW_VERSION_ID) not in past:
                tab.wait_for_timeout(STATE_POLL_S * 1000)   # CDP events arrive while Playwright waits
            assert state(), status
        # A real controlled client, but no app fetches competing with the one event
        # under test. Even a resolved respondWith can leave a response body outstanding.
        page.goto(BASE + HELPER_PATH)
        page.evaluate("() => navigator.serviceWorker.register('/oc-sw.js', {scope: '/'}).then(() => true)")
        controlled(page)
        page.evaluate("() => { window.oldController = navigator.serviceWorker.controller; }")
        page.evaluate(f"() => {{ window.ocE2eHeld = fetch({json.dumps(hold)}).then((r) => r.text()); }}")
        settled(page, f"""() => new Promise((done) => {{
            navigator.serviceWorker.addEventListener('message', (e) => {{
                if (e.data && e.data.type === 'oc-e2e-inflight') done(e.data.list.some((x) => x.includes({json.dumps(hold)}))); }});
            navigator.serviceWorker.controller.postMessage({{type: 'oc-e2e-inflight'}}); }})""")
        worker_offline("0")
        page.evaluate("() => navigator.serviceWorker.getRegistration('/').then((r) => r.update())")
        # Installed and its skipWaiting called: it can only wait for the old worker's event now.
        until(lambda: status.get(NEW_VERSION_ID) == "installed", past=("activating", "activated", "redundant"))
        page.evaluate("() => navigator.serviceWorker.controller.postMessage({type: 'oc-e2e-fetch-go'})")
        assert page.evaluate("() => window.ocE2eHeld") == "go"
        try:
            until(lambda: status.get(NEW_VERSION_ID) == "activated", past=("redundant",))
            page.wait_for_function("""() => window.oldController && navigator.serviceWorker.controller &&
                navigator.serviceWorker.controller !== window.oldController &&
                navigator.serviceWorker.controller.state === 'activated'""", timeout=WAIT_MS)
        except AssertionError:
            # What the old worker (still the page's) is busy with besides the held event.
            print("old worker in flight:", page.evaluate(INFLIGHT_ASK, INFLIGHT_WAIT_MS))
            print("bodies the page never read:", page.evaluate("() => window.ocE2eUnread()"))
            raise
    finally:
        ctx.close()
        worker_offline("1")


@needs_offline
@pytest.mark.skipif(not os.environ.get("E2E_RUN"), reason="set E2E_RUN=<run_dir> (stack.sh up) to turn the Worker's switch")
def test_a_new_worker_takes_over_once_the_old_ones_late_answer_ends(owui, pw):
    old_worker_busy(owui, pw, HOLD_FETCH)


@needs_offline
@pytest.mark.skipif(not os.environ.get("E2E_RUN"), reason="set E2E_RUN=<run_dir> (stack.sh up) to turn the Worker's switch")
def test_a_new_worker_takes_over_once_the_old_ones_open_event_ends(owui, pw):
    old_worker_busy(owui, pw, HOLD_WAIT)

INFLIGHT_WAIT_MS = 3000   # a worker that answers at all does so at once
INFLIGHT_ASK = """(ms) => new Promise((done) => {
    navigator.serviceWorker.addEventListener('message', (e) => {
        if (e.data && e.data.type === 'oc-e2e-inflight') done(e.data.list); });
    navigator.serviceWorker.controller.postMessage({type: 'oc-e2e-inflight'});
    setTimeout(() => done('no answer (a worker without e2e/sw_inflight.js)'), ms); })"""
# The page's fetch answers, kept to tell which bodies it never read (the worker counts as busy until
# a body it gave is read). The last UNREAD_KEPT only.
UNREAD_KEPT = 200
PAGE_READS = """((max) => { const kept = []; const f = window.fetch;
    window.fetch = function (...a) { const p = f.apply(this, a);
        p.then((r) => { kept.push({at: Date.now(), r}); if (kept.length > max) kept.shift(); }, () => {});
        return p; };
    window.ocE2eUnread = () => kept.filter((k) => !k.r.bodyUsed).map((k) => k.at + ' ' + k.r.status + ' ' + k.r.url);
})(%d)""" % UNREAD_KEPT


NEW_VERSION_ID = "1"   # Chrome's id for a fresh profile's second version of the worker (CDP)


def test_settled_asks_again_when_the_page_unloads_under_its_check(pw):
    """Open WebUI reloads itself when a chunk of its app fails to load (a 500 under load), and a check running in the old
    document then fails with "Execution context was destroyed". That is the page not yet settled, not a failed test
    (run 50273708762: the draft test died in warm())."""
    browser = pw.chromium.launch(executable_path=CHROME)   # the job installs Google Chrome only
    try:
        page = browser.new_page()
        page.goto("about:blank")
        # The first document's check reloads it and never answers; the reloaded document (window.name is kept) answers.
        settled(page, """() => { if (window.name === 'seen') return true; window.name = 'seen'; location.reload();
            return new Promise(() => {}); }""")
    finally:
        browser.close()


@needs_offline
def test_warm_kept_leaves_none_of_its_own_reads_unread(owui, pw):
    """The service worker counts as busy until every body it answered with is read, and a new worker waits for it
    (the kill-switch test's takeover, run 50273708762 attempt 1: the machines probe of warm_kept was never read)."""
    chat, _ = new_chat(owui, "stub", "Chat Unread Probe")
    ctx = chrome(pw)
    sign_in(ctx, owui)
    ctx.add_init_script(PAGE_READS)
    try:
        page = ctx.pages[0] if ctx.pages else ctx.new_page()
        warm_kept(page, chat)
        unread = [u for u in page.evaluate("() => window.ocE2eUnread()") if "/api/v1/machines/" in u]
        assert not unread, unread
    finally:
        ctx.close()


HOLD_NEW = "() => caches.open('oc-e2e-never-skip').then(() => true)"
NEW_WAITS = """() => navigator.serviceWorker.getRegistration('/').then((r) => !!r.waiting && !r.installing)"""
# The switch reaches a device by the new worker taking over, or, where Chrome leaves that one waiting, once the app is closed.
BOTH_WAYS = pytest.mark.parametrize("held", [False, True], ids=["app_open", "app_closed"])


@needs_offline
@pytest.mark.skipif(not os.environ.get("E2E_RUN"), reason="set E2E_RUN=<run_dir> (stack.sh up) to turn the Worker's switch")
@BOTH_WAYS
def test_the_kill_switch_drops_the_caches_and_stops_serving(owui, pw, held):
    """The Worker's OFFLINE turned to "0": the browser's next update of the service worker
    deletes its caches, and it answers nothing itself (offline, Chrome's own offline page).
    Its own browser: a request another test intercepted can keep the old worker busy, and a
    new one waits for it."""
    chat, _ = new_chat(owui, "stub", "Chat Kill Switch")
    ctx = chrome(pw)
    sign_in(ctx, owui)
    try:
        page = ctx.pages[0] if ctx.pages else ctx.new_page()
        warm_kept(page, chat)
        page = turned_off(ctx, page, held)
        page.reload()   # the next open
        page.locator("#chat-input").wait_for(timeout=WAIT_MS)
        settled(page, NO_OFFLINE_CACHES)
        ctx.set_offline(True)
        with pytest.raises(Exception, match="ERR_INTERNET_DISCONNECTED"):
            page.reload(timeout=WAIT_MS)
    finally:
        ctx.close()
        worker_offline("1")


OFF_HERE = """() => caches.keys().then((ks) => ks.includes('oc-switched-off') &&
    !ks.some((k) => k.startsWith('oc-shell-') || k.startsWith('oc-api-')))"""


TAKE_OVERS = []   # whether each of the unforced ones hung


def turned_off(ctx, page, held):
    """The Worker's OFFLINE turned to "0" and the browser told to look: marked as off, no cache left. Chrome sometimes leaves
    the new worker waiting (ELI-382); then the app is closed, which is what README.md promises, and a warning counts it.
    `held` forces that hang, so closing the app is tested every time. Returns the page to go on with."""
    tab = ctx.new_page()   # about:blank: keeps the browser up, and hears Chrome's own word on each worker
    status = {}
    cdp = ctx.new_cdp_session(tab)
    cdp.on("ServiceWorker.workerVersionUpdated", lambda ev: status.update({v["versionId"]: v["status"] for v in ev["versions"]}))
    cdp.send("ServiceWorker.enable")
    if held:
        page.evaluate(HOLD_NEW)
    worker_offline("0")
    page.evaluate("() => navigator.serviceWorker.getRegistration('/').then((r) => r.update()).then(() => true)")
    try:
        settled(page, NEW_WAITS if held else OFF_HERE)
        hung = False
    except AssertionError:
        assert not held and "installed" in status.values(), status   # only this hang is met by closing the app
        warnings.warn("the take-over hung: the app was closed (ELI-382)", stacklevel=2)
        hung = True
    if not held:
        TAKE_OVERS.append(hung)
        assert TAKE_OVERS[-2:] != [True, True], "two take-overs in a row hung: not Chrome's rare one"
    if held or hung:
        for p in ctx.pages:   # the app's; the tab allow_notifications() keeps the permission with stays, as a phone keeps it
            if p.url.startswith(BASE):
                p.close()
        until(tab, f"a worker still waits with the app closed: {status}", lambda: "installed" not in status.values())
        tab.goto(BASE + "/")
        settled(tab, OFF_HERE)
        return tab
    tab.close()
    return page


@needs_offline
@BOTH_WAYS
def test_after_the_kill_switch_nothing_starts_by_itself(owui, pw, held):
    """The switch thrown with a message waiting and notifications on: the message is not sent on any event, stays on the device
    and shows with Send, which sends it, once; no cache comes back; the push address stays as it is, and one that goes missing
    is not made again by itself."""
    chat, _ = new_chat(owui, "stub", "Chat Kill Quiet " + uuid.uuid4().hex[:6])
    ctx, page, endpoint = notified_device(pw, owui)
    try:
        warm_kept(page, chat)
        with sends_go(ctx, lambda r: r.abort(SEND_FAILED_ON_NETWORK)):
            queued_offline(ctx, page, chat, "waiting at the switch")
            page.goto("about:blank")   # closed before the network is back
            ctx.set_offline(False)
            page.goto(BASE + "/")
            page.locator("#chat-input").wait_for(timeout=WAIT_MS)
            page = turned_off(ctx, page, held)
        with sends_go(ctx, lambda r: r.fallback()) as tries:
            page.goto(f"{BASE}/c/{chat}")
            item = page.locator(OUTBOX_ITEM)
            item.first.wait_for(timeout=WAIT_MS)
            comes_to_the_front(page)
            page.wait_for_timeout(NOTHING_SENT_S * 1000)
            assert tries == [] and user_texts(owui, chat) == ["hi"]
            assert page.evaluate(OUTBOX_LINE) == "Not sent yet"
            settled(page, NO_OFFLINE_CACHES)
            assert page.evaluate(ENDPOINT) == endpoint and device_on(page)
            item.get_by_role("button", name="Send").click()
            wait_user_texts_pumped(page, owui, chat, ["hi", "waiting at the switch"])
            settled_none_sent(page, owui, chat, ["hi", "waiting at the switch"])
        page.evaluate("async () => (await (await navigator.serviceWorker.getRegistration('/')).pushManager.getSubscription()).unsubscribe()")
        page.goto(BASE + "/")
        assert ready(page) == "needs-enable"
        page.wait_for_timeout(NOTHING_SENT_S * 1000)
        assert page.evaluate(ENDPOINT) is None
    finally:
        ctx.close()
        worker_offline("1")


# --- The new worker never takes over (ELI-713): Chrome can leave it waiting while the old one goes on answering the pages.


@contextlib.contextmanager
def new_worker_held(ctx, page):
    """Every new worker stays waiting. A second page stays open: a lone page's reload may let the new one in."""
    page.evaluate(HOLD_NEW)
    other = ctx.new_page()
    other.goto(BASE + HELPER_PATH)
    controlled(other)
    try:
        yield
    finally:
        other.close()


def look_for_new_worker(page):
    page.evaluate("() => navigator.serviceWorker.getRegistration('/').then((r) => r.update()).then(() => true)")
    settled(page, NEW_WAITS)


# The build live before ELI-713's repair: a device that has it gets the new page script with the old worker, and a page
# that has the new script can meet the old Cloudflare Worker (a rollback).
BUILD_BEFORE = "b22423d"
BUILD_FILES = {"web/oc-sw.js": "worker/web/oc-sw.js", "web/oc-push.js": "worker/web/oc-push.js",
               "examples/cloudflare-worker/src/index.js": "worker/src/index.js"}


def stack_serves(which, files=tuple(BUILD_FILES)):
    """The stack's Worker restarted with those files of the build before (`which` = BUILD_BEFORE), or of this one (None)."""
    root = os.path.dirname(HERE)
    for name in files:
        if which:
            text = subprocess.run(["git", "-C", root, "show", f"{which}:{name}"], check=True, capture_output=True, text=True).stdout
        else:
            text = open(os.path.join(root, name)).read()
        if name.endswith("oc-sw.js"):
            text = open(os.path.join(HERE, "sw_inflight.js")).read() + text
        with open(os.path.join(os.environ["E2E_RUN"], BUILD_FILES[name]), "w") as f:
            f.write(text.replace("../../../web/", "../web/"))
    worker_offline("1")


NEW_SCRIPT = "() => fetch('/static/loader.js', {cache: 'no-store'}).then((r) => r.text()).then((t) => t.includes('x-oc-send'))"


@needs_offline
@pytest.mark.skipif(not os.environ.get("E2E_RUN"), reason="set E2E_RUN=<run_dir> (stack.sh up) to change the Worker's build")
def test_the_new_page_script_with_the_old_worker_sends_a_waiting_message_once(owui, pw):
    """The repair arrives and its worker never takes over: a message written offline goes once."""
    chat, _ = new_chat(owui, "stub", "Chat Mixed Builds " + uuid.uuid4().hex[:6])
    ctx = chrome(pw)
    page = sign_in(ctx, owui)
    try:
        stack_serves(BUILD_BEFORE)
        warm(page, chat)
        with new_worker_held(ctx, page):
            stack_serves(None)
            look_for_new_worker(page)
            settled(page, NEW_SCRIPT)   # the old worker serves its kept script once more, then the new one
            queued_offline(ctx, page, chat, "written between two builds")
            assert page.evaluate("() => window.ocOutbox.entries().then((l) => l.map((x) => x.auto))") == [True]   # the new script
            with sends_go(ctx, lambda r: r.fallback()) as tries:
                ctx.set_offline(False)
                wait_user_texts_pumped(page, owui, chat, ["hi", "written between two builds"])
                settled_none_sent(page, owui, chat, ["hi", "written between two builds"])
                page.wait_for_timeout(NOTHING_SENT_S * 1000)
                assert user_texts(owui, chat) == ["hi", "written between two builds"]
                assert len(tries) == 1, tries
    finally:
        ctx.close()
        stack_serves(None)


@needs_offline
@pytest.mark.skipif(not os.environ.get("E2E_RUN"), reason="set E2E_RUN=<run_dir> (stack.sh up) to change the Worker's build")
def test_the_old_page_script_under_the_new_worker_loses_no_message(owui, pw):
    """The repair's worker takes over a page still open with the old script: what is written there offline is sent at most
    once by it, and what it leaves waiting is on the device for the new script, where Send sends it, once."""
    chat, _ = new_chat(owui, "stub", "Chat Old Page " + uuid.uuid4().hex[:6])
    words = "written in the old page"
    ctx = chrome(pw)
    page = sign_in(ctx, owui)
    try:
        stack_serves(BUILD_BEFORE)
        warm(page, chat)
        page.evaluate("() => { window.ocE2eOld = navigator.serviceWorker.controller; }")
        stack_serves(None)
        page.evaluate("() => navigator.serviceWorker.getRegistration('/').then((r) => r.update()).then(() => true)")
        settled(page, "() => !!window.ocE2eOld && navigator.serviceWorker.controller !== window.ocE2eOld")   # this page, not reloaded
        ctx.set_offline(True)
        page.locator("#oc-offline").wait_for(timeout=WAIT_MS)
        send(page, words)
        settled(page, f"() => ({OUTBOX_COUNT})().then((n) => n === 1)")
        ctx.set_offline(False)
        page.wait_for_timeout(NOTHING_SENT_S * 1000)
        by_old = user_texts(owui, chat)
        note("old page", f"sent by the old script: {by_old}")
        assert by_old in (["hi"], ["hi", words])
        page.goto("about:blank")
        page.goto(f"{BASE}/c/{chat}")
        settled(page, NEW_SCRIPT)
        page.goto(f"{BASE}/c/{chat}")
        page.locator("#chat-input").wait_for(timeout=WAIT_MS)
        if by_old == ["hi"]:
            item = page.locator(OUTBOX_ITEM)
            item.first.wait_for(timeout=WAIT_MS)
            assert words in item.first.inner_text()
            item.get_by_role("button", name="Send").click()
        wait_user_texts_pumped(page, owui, chat, ["hi", words])
        settled_none_sent(page, owui, chat, ["hi", words])
        page.wait_for_timeout(NOTHING_SENT_S * 1000)
        assert user_texts(owui, chat) == ["hi", words]
    finally:
        ctx.close()
        stack_serves(None)


@needs_offline
@pytest.mark.skipif(not os.environ.get("E2E_RUN"), reason="set E2E_RUN=<run_dir> (stack.sh up) to change the Worker's build")
def test_after_a_rollback_a_waiting_message_is_kept_not_lost(owui, pw):
    """A page with the new script and the old Cloudflare Worker, which does not know the outbox's send: nothing is sent and
    the message stays on the device, also with the old script, and goes once the new build is back."""
    chat, _ = new_chat(owui, "stub", "Chat Rolled Back " + uuid.uuid4().hex[:6])
    ctx = chrome(pw)
    page = sign_in(ctx, owui)
    try:
        queued_offline(ctx, page, chat, "written before the rollback")
        stack_serves(BUILD_BEFORE)
        with sends_go(ctx, lambda r: r.fallback()) as tries:
            ctx.set_offline(False)
            until(page, "the outbox did not try", lambda: tries)
            page.wait_for_timeout(NOTHING_SENT_S * 1000)
            assert user_texts(owui, chat) == ["hi"]
            assert page.evaluate(OUTBOX_COUNT) == 1
            page.goto(f"{BASE}/c/{chat}")   # the old script, from here or from the load after
            page.goto(f"{BASE}/c/{chat}")
            page.wait_for_timeout(NOTHING_SENT_S * 1000)
            assert user_texts(owui, chat) == ["hi"]
            stack_serves(None)
            page.goto(f"{BASE}/c/{chat}")
            settled(page, NEW_SCRIPT)
            page.goto(f"{BASE}/c/{chat}")
            wait_user_texts_pumped(page, owui, chat, ["hi", "written before the rollback"])
            settled_none_sent(page, owui, chat, ["hi", "written before the rollback"])
    finally:
        ctx.close()
        stack_serves(None)


# --- Offline open, every case gets the app's own screen: no page kept to open, the
# notifications offer offline, a chat with no copy on this device.

OFFLINE_PAGE = "#oc-offline-page"   # oc-sw.js offlinePage()
OFFER = "#oc-push-offer"
NOT_SAVED_PILL = "#oc-not-saved"
PAGE_KEPT = "() => caches.open('oc-shell-v1').then((c) => c.match('/')).then((r) => !!r)"
NOTHING_LOADED = "() => performance.getEntriesByType('resource').length === 0"


def own_chrome(pw, token):
    """chrome() signed in as `token`, with no notification permission asked yet."""
    ctx = chrome(pw)
    sign_in(ctx, token)
    return ctx, (ctx.pages[0] if ctx.pages else ctx.new_page())


@needs_offline
def test_with_no_page_kept_and_no_network_the_app_shows_its_own_offline_page(owui, pw):
    """No page kept to open (dropped: a new Open WebUI, an expired sign-in) and no network: the
    worker's own page with Open WebUI's name and icon, kept with the page, and nothing loaded.
    Never the browser's offline page. The network back: it opens the app by itself."""
    chat, _ = new_chat(owui, "stub", "Chat Offline Page")
    with urllib.request.urlopen(BASE + "/manifest.json", timeout=30) as r:
        name = json.loads(r.read())["name"]
    ctx, page = own_chrome(pw, owui)
    try:
        warm(page, chat)
        settled(page, PAGE_KEPT)
        page.evaluate("() => caches.open('oc-shell-v1').then((c) => c.delete('/'))")
        ctx.set_offline(True)
        try:
            page.reload(timeout=WAIT_MS)
            page.locator(OFFLINE_PAGE).wait_for(timeout=WAIT_MS)
            shot(page, "offline-page")
            assert page.locator("h1").inner_text() == name
            assert page.locator("img").get_attribute("src").startswith("data:image/")
            assert page.evaluate(NOTHING_LOADED), page.evaluate("() => performance.getEntriesByType('resource').map((r) => r.name)")
        finally:
            ctx.set_offline(False)
        page.locator("#chat-input").wait_for(timeout=WAIT_MS)
        assert urllib.parse.urlparse(page.url).path == f"/c/{chat}"
    finally:
        ctx.close()


@needs_offline
def test_offline_the_notifications_offer_steps_aside_for_the_pill(owui, pw):
    """The "Enable notifications" offer sits where the offline pill is: offline it goes, and it
    comes back with the network."""
    chat, _ = new_chat(owui, "stub", "Chat Offer Offline")
    ctx, page = own_chrome(pw, owui)
    offer, pill = page.locator(OFFER), page.locator("#oc-offline")
    try:
        warm(page, chat)
        assert ready(page) == "no-permission"
        offer.wait_for(timeout=WAIT_MS)
        ctx.set_offline(True)
        try:
            pill.wait_for(timeout=WAIT_MS)
            offer.wait_for(state="detached", timeout=WAIT_MS)
            shot(page, "offline-offer")
            assert offer.count() == 0, "the offer covers the offline pill"
        finally:
            ctx.set_offline(False)
        offer.wait_for(timeout=WAIT_MS)
        pill.wait_for(state="detached", timeout=WAIT_MS)
    finally:
        ctx.close()


@pytest.mark.xfail(strict=True, reason="ELI-653: with the cookie sign-in, a load without a network ends on Open WebUI's sign-in page")
@needs_offline
def test_opened_offline_the_app_shows_the_pill_and_no_notifications_offer(owui, pw):
    """The same with the app opened offline."""
    chat, _ = new_chat(owui, "stub", "Chat Offer Opened Offline")
    ctx, page = own_chrome(pw, owui)
    try:
        warm(page, chat)
        ctx.set_offline(True)
        page.reload(timeout=WAIT_MS)
        page.locator("#oc-offline").wait_for(timeout=WAIT_MS)
        assert ready(page) == "no-permission"
        assert page.locator(OFFER).count() == 0, "the offer covers the offline pill"
    finally:
        ctx.set_offline(False)
        ctx.close()


@needs_offline
@pytest.mark.xfail(strict=True, reason="ELI-653: with the cookie sign-in, a load without a network ends on Open WebUI's sign-in page")
def test_a_chat_not_saved_here_keeps_its_address_offline_and_opens_once_back(owui, browser):
    """Offline, the sidebar lists the chats; one never opened on this device has no copy here.
    Open WebUI takes its "chat not found" path (to "/"): the page stays on the chat's address with
    a pill saying why, and opens the chat once the network is back."""
    ctx, page = browser
    page.bring_to_front()
    unread, msg = new_chat(owui, "stub", "Chat Not Saved " + uuid.uuid4().hex[:6])
    reply(owui, "stub", unread, msg)
    wait_done(owui, unread, msg)
    text = [m for m in history(owui, unread)["messages"].values() if m["role"] == "assistant"][0]["content"]
    text = text.strip().splitlines()[0][:30]
    read, _ = new_chat(owui, "stub", "Chat Saved Here")
    warm(page, read)   # the sidebar's list, read after both chats were made, is kept
    ctx.set_offline(True)
    try:
        page.reload(timeout=WAIT_MS)
        link = sidebar_link(page, unread)
        link.wait_for(timeout=WAIT_MS)
        shot(page, "offline-sidebar")
        link.click()
        try:
            page.locator(NOT_SAVED_PILL).wait_for(timeout=WAIT_MS)
        finally:
            print("address after the open:", page.url)
        page.wait_for_timeout(MENU_DRAWN_WAIT_MS)   # SvelteKit's own history writes after the navigation
        shot(page, "offline-not-saved")
        assert urllib.parse.urlparse(page.url).path == f"/c/{unread}"
        assert page.locator("#oc-offline").count() == 0, "two pills in one place"
    finally:
        ctx.set_offline(False)
    page.get_by_text(text, exact=False).first.wait_for(timeout=WAIT_MS)
    assert urllib.parse.urlparse(page.url).path == f"/c/{unread}"
    assert page.locator(NOT_SAVED_PILL).count() == 0



# --- A draft in the message box is never lost: not by the app being closed and opened again
# (a phone app killed in the background), not by a message posted into the open chat.

BOX_TEXT = "() => document.getElementById('chat-input')?.innerText ?? ''"
OWUI_DRAFT = "(c) => sessionStorage.getItem('chat-input-' + c) || ''"   # Open WebUI's own draft (Chat.svelte saveDraft)
DRAFT_STATE = """() => ({box: document.getElementById('chat-input')?.innerText, url: location.pathname,
  session: Object.fromEntries(Object.keys(sessionStorage).filter((k) => k.startsWith('chat-input')).map((k) => [k, sessionStorage.getItem(k)])),
  copies: Object.keys(localStorage).filter((k) => k.startsWith('oc-draft:')),
  state: window.ocPushState})"""
DRAFT_COPIES = "() => Object.keys(localStorage).filter((k) => k.startsWith('oc-draft:'))"   # oc-push.js DRAFT_COPY
COPY_OF = "(c) => Object.keys(localStorage).some((k) => k.startsWith('oc-draft:') && k.endsWith(':' + c))"   # this chat's copy


def signed_in(ctx, token):
    return sign_in(ctx, token)


def type_draft(page, chat, text):
    """Typed with the keyboard, then held until Open WebUI has saved it as the chat's draft."""
    page.wait_for_function(BOX_TAKES_TEXT, timeout=WAIT_MS)
    page.locator("#chat-input").click()
    page.keyboard.type(text)
    page.wait_for_function(f"(c) => ({OWUI_DRAFT})(c).includes({json.dumps(text)})", arg=chat, timeout=WAIT_MS)


@needs_offline
def test_a_draft_outlives_the_app_being_closed_and_opened_again(owui, pw):
    """A draft typed in a chat is still in the box after the app is closed and opened again on
    the same device (a phone app killed in the background): Open WebUI keeps drafts only for the
    life of the tab (sessionStorage)."""
    chat, _ = new_chat(owui, "stub", "Chat Draft Cold " + uuid.uuid4().hex[:6])
    text = "a draft typed before the app closed"
    profile = profiles.new_profile()
    ctx = chrome(pw, profile)
    try:
        page = signed_in(ctx, owui)
        warm(page, chat)
        type_draft(page, chat, text)
        assert page.evaluate(DRAFT_COPIES), "the draft has no copy that outlives the tab"
    finally:
        ctx.close()
    ctx = chrome(pw, profile)   # its login is in the profile
    try:
        page = ctx.pages[0] if ctx.pages else ctx.new_page()
        page.goto(f"{BASE}/c/{chat}")
        page.locator("#chat-input").wait_for(timeout=WAIT_MS)
        page.get_by_text("hi", exact=True).first.wait_for(timeout=WAIT_MS)
        try:
            page.wait_for_function(f"() => ({BOX_TEXT})().includes({json.dumps(text)})", timeout=WAIT_MS)
        except Exception:
            shot(page, "draft-after-reopen")   # an old build: the empty box
            raise AssertionError("draft not back: " + json.dumps(page.evaluate(DRAFT_STATE)))
        shot(page, "draft-after-reopen")
    finally:
        ctx.close()


def test_a_draft_outlives_a_reload(owui, browser):
    """A draft typed in a chat is still in the box after the page is loaded again in the same
    tab. Open WebUI 0.13.2 alone loses it: its load clears the box, and a delayed save of that
    empty box lands after its own restore (checked on Open WebUI's own port, no add-on)."""
    ctx, page = browser
    page.bring_to_front()
    chat, _ = new_chat(owui, "stub", "Chat Draft Reload " + uuid.uuid4().hex[:6])
    warm(page, chat)
    text = "a draft before a reload"
    type_draft(page, chat, text)
    page.reload()
    page.locator("#chat-input").wait_for(timeout=WAIT_MS)
    page.get_by_text("hi", exact=True).first.wait_for(timeout=WAIT_MS)
    try:
        page.wait_for_function(f"() => ({BOX_TEXT})().includes({json.dumps(text)})", timeout=WAIT_MS)
    except Exception:
        raise AssertionError("draft not back: " + json.dumps(page.evaluate(DRAFT_STATE)))
    # Open WebUI's own delayed save comes after: the draft must still be there once it has
    # saved, and be what Open WebUI keeps as the chat's draft.
    page.wait_for_function(f"(c) => ({OWUI_DRAFT})(c).includes({json.dumps(text)})", arg=chat, timeout=WAIT_MS)
    assert text in page.evaluate(BOX_TEXT)
    page.evaluate("() => document.getElementById('chat-input').editor.commands.clearContent(true)")


# Every WebSocket the page opens (Open WebUI's socket.io among them), so a test can drop the connection.
# Socket.IO over the WebSocket (Engine.IO message "4" + Socket.IO packet type): "40" the server's namespace connect (the
# socket can take events from then on), "42" an event, "43" the answer to one sent with an ack id.
SIO_CONNECTED, SIO_EVENT, SIO_ACK = "40", "42", "43"
KEEP_SOCKETS = f"""(() => {{ const W = window.WebSocket; window.ocTestSockets = [];
  window.WebSocket = function (...a) {{ const w = new W(...a); window.ocTestSockets.push(w);
    w.addEventListener('message', (e) => {{ if (String(e.data).startsWith('{SIO_CONNECTED}')) w.ocConnected = true; }}); return w; }};
  window.WebSocket.prototype = W.prototype; Object.assign(window.WebSocket, W); }})();"""
DROP_SOCKETS = "() => window.ocTestSockets.forEach((w) => w.close())"


def test_a_draft_outlives_a_socket_reconnect(owui, pw):
    """A guard, not a fail-first (green on main before and after #8): the connection drops and comes back while a reply is unfinished (a phone's network change
    while the agent answers), with no page load: Open WebUI joins the chat's room again, asks for
    its tasks and reads the chat again (Chat.svelte handleSocketConnect). The draft stays in the box."""
    chat, _ = new_chat(owui, "stub", "Chat Draft Reconnect " + uuid.uuid4().hex[:6])   # its answer: not done
    text = "a draft before the connection dropped"
    ctx = chrome(pw)
    try:
        ctx.add_init_script(KEEP_SOCKETS)
        page = signed_in(ctx, owui)
        warm(page, chat)
        type_draft(page, chat, text)
        origin = page.evaluate("() => performance.timeOrigin")
        with page.expect_response(lambda r: r.url.endswith(f"/api/v1/chats/{chat}") and r.request.method == "GET",
                                  timeout=WAIT_MS):
            page.evaluate(DROP_SOCKETS)   # socket.io connects again by itself
        # Settled: a socket open again (the connect handler ran: its chat read above came after it),
        # and the page drawn twice since that read's answer.
        page.wait_for_function("() => window.ocTestSockets.some((w) => w.readyState === WebSocket.OPEN)", timeout=WAIT_MS)
        page.evaluate("() => new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok)))")
        assert page.evaluate("() => performance.timeOrigin") == origin, "the page was loaded again"
        shot(page, "draft-after-reconnect")
        assert text in page.evaluate(BOX_TEXT), "draft gone: " + json.dumps(page.evaluate(DRAFT_STATE))
    finally:
        ctx.close()



def test_a_sent_draft_is_not_put_back(owui, browser):
    """A draft that was sent is gone for good: after the send and a reload, the box is empty."""
    ctx, page = browser
    page.bring_to_front()
    chat, _ = new_chat(owui, "stub", "Chat Draft Sent " + uuid.uuid4().hex[:6])
    warm(page, chat)
    type_draft(page, chat, "a draft that is sent")
    page.keyboard.press("Enter")
    page.get_by_text("a draft that is sent").first.wait_for(timeout=WAIT_MS)
    # Open WebUI draws the message, then sends it: the copy goes with the send.
    page.wait_for_function(f"(c) => !({COPY_OF})(c)", arg=chat, timeout=WAIT_MS)
    page.reload()
    page.locator("#chat-input").wait_for(timeout=WAIT_MS)
    page.get_by_text("a draft that is sent").first.wait_for(timeout=WAIT_MS)
    assert page.evaluate(BOX_TEXT).strip() == ""


def post_like_owui_send(token, chat, text, model):
    """The manager's owui_send (projects/session-manager/owui_send.py _send_locked), step by step:
    a user message and an assistant stub written into the chat, chat:reload to the open tab, then
    the completion request for the stub (read to its end)."""
    c = api(f"/api/v1/chats/{chat}", token=token)["chat"]
    h, leaf = c["history"], c["history"]["currentId"]
    uid, aid, now = str(uuid.uuid4()), str(uuid.uuid4()), int(time.time())
    umsg = {"id": uid, "parentId": leaf, "childrenIds": [aid], "role": "user", "content": text,
            "timestamp": now, "models": [model]}
    amsg = {"id": aid, "parentId": uid, "childrenIds": [], "role": "assistant", "content": "",
            "timestamp": now, "done": False, "model": model, "modelName": model, "modelIdx": 0}
    h["messages"][leaf].setdefault("childrenIds", []).append(uid)
    h["messages"][uid], h["messages"][aid], h["currentId"] = umsg, amsg, aid
    c.setdefault("messages", []).extend([umsg, amsg])
    api(f"/api/v1/chats/{chat}", {"chat": c}, token)
    api(f"/api/v1/chats/{chat}/messages/{aid}/event", {"type": "chat:reload", "data": {}}, token)
    req = urllib.request.Request(OWUI + "/api/chat/completions", method="POST", data=json.dumps(
        {"model": model, "messages": [{"role": "user", "content": text}], "stream": True, "chat_id": chat,
         "id": aid, "assistant_message_id": aid, "user_message": umsg, "session_id": "e2e-send"}).encode(),
        headers={"Content-Type": "application/json", "Authorization": "Bearer " + live_token(token)})
    with urllib.request.urlopen(req, timeout=120) as r:
        r.read()
    return aid


def test_a_draft_outlives_a_message_posted_into_the_open_chat(owui, browser):
    """Typing in a chat while another sender posts into it the way owui_send does (the message,
    chat:reload, the reply): the posted message and its reply show, and the draft stays in the box."""
    ctx, page = browser
    page.bring_to_front()
    chat, _ = new_chat(owui, "stub", "Chat Draft Post " + uuid.uuid4().hex[:6])
    warm(page, chat)
    text = "a draft typed while a message came in"
    type_draft(page, chat, text)
    aid = post_like_owui_send(owui, chat, "posted from outside", "stub")
    page.get_by_text("posted from outside").first.wait_for(timeout=WAIT_MS)
    end = time.time() + WAIT_MS / 1000
    while not history(owui, chat)["messages"][aid].get("done"):
        assert time.time() < end, "the posted message's reply never finished"
        time.sleep(STATE_POLL_S)
    page.locator("#send-message-button").wait_for(timeout=WAIT_MS)   # the page has the reply's end: Send, not Stop
    assert text in page.evaluate(BOX_TEXT), f"draft gone: {page.evaluate(BOX_TEXT)!r}"
    page.evaluate("() => document.getElementById('chat-input').editor.commands.clearContent(true)")


def test_a_draft_copy_goes_once_its_chat_is_deleted_elsewhere(owui, browser):
    """Drafts in two chats; one chat is deleted elsewhere (another device: the API). The next
    load drops that chat's copy and keeps the other's."""
    ctx, page = browser
    page.bring_to_front()
    gone, _ = new_chat(owui, "stub", "Chat Draft Gone " + uuid.uuid4().hex[:6])
    kept, _ = new_chat(owui, "stub", "Chat Draft Kept " + uuid.uuid4().hex[:6])
    warm(page, gone)
    type_draft(page, gone, "a draft in a chat about to be deleted")
    warm(page, kept)
    type_draft(page, kept, "a draft in a chat that stays")
    copy_of = COPY_OF
    assert page.evaluate(copy_of, gone) and page.evaluate(copy_of, kept)
    api(f"/api/v1/chats/{gone}", token=owui, method="DELETE")
    page.reload()
    page.locator("#chat-input").wait_for(timeout=WAIT_MS)
    page.wait_for_function(f"(c) => !({copy_of})(c)", arg=gone, timeout=WAIT_MS)
    assert page.evaluate(copy_of, kept), "the copy of a chat that still exists was dropped"
    page.evaluate("() => document.getElementById('chat-input').editor.commands.clearContent(true)")


# --- The outbox: a message sent with no network waits on the device and goes once
# the network is back, as one message, once.

OUTBOX_ITEM = "#oc-outbox .oc-outbox-item"
# Always a promise. -1: the page is loading and its script is not there yet (after a lost send the page reloads itself).
OUTBOX_COUNT = "async () => window.ocOutbox ? (await window.ocOutbox.entries()).length : -1"
NOTICE = "#oc-push-notice"
SEND_FAILED_ON_NETWORK = "internetdisconnected"


def lines(text):
    """A message's lines, blank ones left out: Open WebUI writes a blank line of its box as "  "."""
    return "\n".join(x.strip() for x in str(text).splitlines() if x.strip())


def user_texts(token, chat):
    return [lines(m.get("content")) for m in history(token, chat)["messages"].values() if m["role"] == "user"]


def wait_user_texts(token, chat, want):
    """Until the server's user messages are `want` (a poll of the saved chat)."""
    end = time.time() + WAIT_MS / 1000
    while user_texts(token, chat) != want:
        assert time.time() < end, f"server user messages {user_texts(token, chat)} != {want}"
        time.sleep(STATE_POLL_S)


def settled_none_sent(page, token, chat, want):
    """Nothing more is sent: the outbox is empty and the server has `want` (one state each)."""
    settled(page, f"() => ({OUTBOX_COUNT})().then((n) => n === 0)")
    assert user_texts(token, chat) == want


def send(page, text):
    page.wait_for_function(BOX_TAKES_TEXT, timeout=WAIT_MS)
    page.locator("#chat-input").focus()
    page.keyboard.type(text)
    page.keyboard.press("Enter")


@needs_offline
def test_messages_sent_offline_wait_and_go_once_as_one_message(owui, browser):
    """Two messages sent offline wait above the box, the box is empty, the server has nothing; back online they go by
    themselves as ONE message, joined with a blank line, and the waiting ones go. A load afterwards sends nothing again."""
    ctx, page = browser
    page.bring_to_front()
    chat, _ = new_chat(owui, "stub", "Chat Outbox " + uuid.uuid4().hex[:6])
    warm(page, chat)
    ctx.set_offline(True)
    try:
        page.locator("#oc-offline").wait_for(timeout=WAIT_MS)
        send(page, "first offline")
        send(page, "second offline")
        page.locator(OUTBOX_ITEM).nth(1).wait_for(timeout=WAIT_MS)
        assert page.locator("#chat-input").inner_text().strip() == ""
        shot(page, "outbox-waiting")
        assert page.locator(OUTBOX_ITEM).count() == 2
        # What waits is not also a draft: no copy of it, and the box stays empty.
        assert not page.evaluate(COPY_OF, chat), "a text in the outbox kept its draft copy"
        assert page.evaluate(BOX_TEXT).strip() == ""
        assert user_texts(owui, chat) == ["hi"]
    finally:
        ctx.set_offline(False)
    wait_user_texts(owui, chat, ["hi", "first offline\nsecond offline"])
    page.locator(OUTBOX_ITEM).first.wait_for(state="detached", timeout=WAIT_MS)
    settled_none_sent(page, owui, chat, ["hi", "first offline\nsecond offline"])
    page.reload()
    page.locator("#chat-input").wait_for(timeout=WAIT_MS)
    settled_none_sent(page, owui, chat, ["hi", "first offline\nsecond offline"])


SENDS = ("/api/chat/completions", "/oc-push-state")   # Open WebUI's own send, and the outbox's by the Worker
OUTBOX_LINE = "() => document.querySelector('.oc-outbox-item [role=status]')?.textContent"
SOCKETS = """(() => { const S = window.WebSocket; window.__sockets = [];
    window.WebSocket = class extends S { constructor(...a) { super(...a); window.__sockets.push(this); } }; })()"""


@contextlib.contextmanager
def sends_go(ctx, how):
    """Every send meets `how(route)`; yields the list of their addresses."""
    seen = []
    def meet(route):
        r = route.request
        if r.method != "POST" or (r.url.endswith(SENDS[1]) and not r.headers.get("x-oc-send")):
            return route.fallback()
        seen.append(r.url)
        return how(route)
    for path in SENDS:
        ctx.route("**" + path, meet)
    try:
        yield seen
    finally:
        for path in SENDS:
            ctx.unroute("**" + path, meet)


def queued_offline(ctx, page, chat, text):
    warm(page, chat)
    ctx.set_offline(True)
    page.locator("#oc-offline").wait_for(timeout=WAIT_MS)
    send(page, text)
    page.locator(OUTBOX_ITEM).first.wait_for(timeout=WAIT_MS)
    assert page.evaluate(OUTBOX_LINE) == "Waiting for the network"


def until(page, what, fn):
    end = time.time() + WAIT_MS / 1000
    while not fn():
        assert time.time() < end, what
        page.wait_for_timeout(100)


WHERE_IS_THE_TEXT = """async () => ({box: document.getElementById('chat-input')?.innerText,
    focus: document.activeElement?.id || document.activeElement?.tagName,
    locked: !!document.getElementById('chat-input')?.closest('form')?.inert, online: navigator.onLine,
    outbox: (await window.ocOutbox?.entries())?.map((x) => [x.text, x.auto, x.reason]), held: window.ocOutboxHeld,
    says: [...document.querySelectorAll('.oc-outbox-item [role=status]')].map((x) => x.textContent),
    drafts: Object.keys(localStorage).filter((k) => k.startsWith('oc-draft:')).map((k) => localStorage[k])})"""


def wait_user_texts_pumped(page, token, chat, want):
    """wait_user_texts for a test that answers the send itself: its sleep would hold that answer up."""
    try:
        until(page, f"server user messages are not {want}", lambda: user_texts(token, chat) == want)
    except AssertionError as e:   # where the text is instead
        raise AssertionError(f"{e}\nserver: {user_texts(token, chat)}\npage: {json.dumps(page.evaluate(WHERE_IS_THE_TEXT))}") from None


def comes_to_the_front(page):
    page.evaluate("() => document.dispatchEvent(new Event('visibilitychange'))")


@needs_offline
def test_a_send_that_fails_is_tried_again_on_a_page_where_nothing_else_is_answered(owui, pw):
    """ELI-713: the first try after a failed send waited for any other request to be answered; Open WebUI can be quiet for
    a minute. Here none of its own requests is answered after the send: only the sends and what the outbox asks before
    one (the account and the chat, marked x-oc-own, and whether the model is still there)."""
    chat, _ = new_chat(owui, "stub", "Chat Quiet " + uuid.uuid4().hex[:6])
    ctx = chrome(pw)
    page = sign_in(ctx, owui)
    try:
        warm(page, chat)
        with sends_go(ctx, lambda r: r.abort(SEND_FAILED_ON_NETWORK) if len(tries) == 1 else r.fallback()) as tries:
            page.wait_for_function(BOX_TAKES_TEXT, timeout=WAIT_MS)
            page.evaluate("""() => { const f = window.fetch;   // gone with the page: the load after it has all its answers
                window.fetch = function (input, init) {
                    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
                    const ours = new Headers(init?.headers || (input instanceof Request ? input.headers : undefined)).has('x-oc-own');
                    return ours || ['/api/chat/completions', '/api/models'].includes(url.pathname) ? f.call(this, input, init)
                        : new Promise(() => {}); }; }""")
            send(page, "sent on a quiet page")
            until(page, "no try after the failed send", lambda: len(tries) >= 2)
            wait_user_texts_pumped(page, owui, chat, ["hi", "sent on a quiet page"])
            settled_none_sent(page, owui, chat, ["hi", "sent on a quiet page"])
            assert len(tries) == 2, tries
    finally:
        ctx.close()


@needs_offline
def test_a_send_that_fails_on_the_network_is_tried_once_for_each_real_event(owui, pw):
    """Lie-fi (ELI-713): the device says online and reads get through, sends fail. After the first failure the page loads again
    and tries once more; then nothing by itself (no loop, ELI-586), and exactly one try for each of: the network back, the
    socket back, the app to the front, the chat opened. The line says what it waits for. The network good: it goes, once."""
    chat, _ = new_chat(owui, "stub", "Chat Lie-fi " + uuid.uuid4().hex[:6])
    other, _ = new_chat(owui, "stub", "Chat Beside " + uuid.uuid4().hex[:6])
    ctx = chrome(pw)
    page = sign_in(ctx, owui)
    ctx.add_init_script(SOCKETS)
    def network_back():
        ctx.set_offline(True)
        page.locator("#oc-offline").wait_for(timeout=WAIT_MS)
        ctx.set_offline(False)
    def opened_again():
        for c in (other, chat):   # a click on the link itself: the list may have it out of view
            sidebar_link(page, c).evaluate("(a) => a.click()")
            page.wait_for_function("(c) => location.pathname === '/c/' + c", arg=c, timeout=WAIT_MS)
    def socket_back():
        page.evaluate("() => window.__sockets.filter((s) => s.url.includes('/ws/socket.io')).forEach((s) => s.close())")
    try:
        warm(page, chat)
        with sends_go(ctx, lambda r: r.abort(SEND_FAILED_ON_NETWORK)) as tries:
            send(page, "sent on lie-fi")
            until(page, "the load after it did not try", lambda: len(tries) >= 2)
            for n, event in enumerate((None, network_back, socket_back, lambda: comes_to_the_front(page), opened_again)):
                if event:
                    event()
                until(page, f"event {n}: no try", lambda: len(tries) >= 2 + n)
                page.wait_for_function("(c) => window.ocOutboxHeld === c", arg=chat, timeout=WAIT_MS)
                page.wait_for_timeout(NOTHING_SENT_S * 1000)
                assert len(tries) == 2 + n, (n, tries)
                assert page.evaluate(OUTBOX_LINE) == "Waiting for the network"
            assert user_texts(owui, chat) == ["hi"]
        comes_to_the_front(page)
        wait_user_texts(owui, chat, ["hi", "sent on lie-fi"])
        settled_none_sent(page, owui, chat, ["hi", "sent on lie-fi"])
    finally:
        ctx.close()


@needs_offline
@pytest.mark.parametrize("ending", ["second_fails", "second_refused_for_its_parent", "both_fail"])
def test_a_message_sent_while_a_waiting_one_is_on_its_way_keeps_its_own_fate(owui, pw, ending):
    """ELI-713 (W8): the first is on its way and slow; the person sends a second in the same chat. Whatever happens to the
    second is not the first's: neither is lost, stored twice or marked refused, and both reach the chat, in order."""
    chat, _ = new_chat(owui, "stub", "Chat Two " + uuid.uuid4().hex[:6])
    ctx = chrome(pw)
    page = sign_in(ctx, owui)
    held = []
    texts = lambda: page.locator(OUTBOX_ITEM + " > div:first-child").all_inner_texts()
    try:
        queued_offline(ctx, page, chat, "first")
        with sends_go(ctx, lambda r: held.append(r) if len(held) < 2 else r.fallback()):
            ctx.set_offline(False)
            until(page, "the first did not go", lambda: len(held) == 1)
            page.wait_for_function(BOX_TAKES_TEXT, timeout=WAIT_MS)
            send(page, "second")
            until(page, "the second did not go", lambda: len(held) == 2)
            if ending == "second_refused_for_its_parent":
                held[1].fallback()   # Open WebUI's own 409: the first is not there yet
            else:
                held[1].abort(SEND_FAILED_ON_NETWORK)
            until(page, f"not both on the device: {ending}", lambda: texts() == ["first", "second"])
            if ending == "both_fail":
                held[0].abort(SEND_FAILED_ON_NETWORK)
                page.wait_for_timeout(NOTHING_SENT_S * 1000)
                assert texts() == ["first", "second"] and user_texts(owui, chat) == ["hi"]
                want = ["hi", "first\nsecond"]   # one message; user_texts() leaves the blank line between them out
                comes_to_the_front(page)
            else:
                held[0].fallback()
                want = ["hi", "first", "second"]
            wait_user_texts_pumped(page, owui, chat, want)
            settled_none_sent(page, owui, chat, want)
            page.wait_for_timeout(NOTHING_SENT_S * 1000)
            assert user_texts(owui, chat) == want
    finally:
        ctx.close()


@needs_offline
def test_an_event_between_the_click_and_the_send_does_not_let_go_of_the_message(owui, pw):
    """ELI-713: the app comes to the front just after the outbox's click, before Open WebUI has sent. That send is still the
    outbox's own: the message leaves the device, once."""
    chat, _ = new_chat(owui, "stub", "Chat Just After " + uuid.uuid4().hex[:6])
    ctx = chrome(pw)
    page = sign_in(ctx, owui)
    try:
        queued_offline(ctx, page, chat, "just after the click")
        page.evaluate("""() => document.addEventListener('click', (e) => {
            if (e.target.closest?.('#send-message-button')) document.dispatchEvent(new Event('visibilitychange')); }, true)""")
        with sends_go(ctx, lambda r: r.fallback()) as tries:
            ctx.set_offline(False)
            wait_user_texts_pumped(page, owui, chat, ["hi", "just after the click"])
            settled_none_sent(page, owui, chat, ["hi", "just after the click"])
            assert len(tries) == 1 and tries[0].endswith(SENDS[1]), tries
    finally:
        ctx.close()


@needs_offline
def test_a_send_the_server_took_without_an_answer_is_never_sent_twice(owui, pw):
    """ELI-713: the message reached the server, the answer was lost. For Open WebUI's own send and for the outbox's: the next
    try finds it there by its id, sends nothing, and it leaves the device."""
    ctx = chrome(pw)
    page = sign_in(ctx, owui)
    def lost_answer(route):
        route.fetch()
        route.abort(SEND_FAILED_ON_NETWORK)
    try:
        for own in (False, True):
            chat, _ = new_chat(owui, "stub", "Chat Lost Answer " + uuid.uuid4().hex[:6])
            with sends_go(ctx, lost_answer) as tries:
                if own:
                    queued_offline(ctx, page, chat, "answer lost")
                    ctx.set_offline(False)
                else:
                    warm(page, chat)
                    send(page, "answer lost")
                # Not wait_user_texts: its sleep would hold up this test's own answer to the send.
                wait_user_texts_pumped(page, owui, chat, ["hi", "answer lost"])
                page.wait_for_timeout(NOTHING_SENT_S * 1000)
                comes_to_the_front(page)
                settled_none_sent(page, owui, chat, ["hi", "answer lost"])
                page.wait_for_timeout(NOTHING_SENT_S * 1000)
                assert len(tries) == 1 and tries[0].endswith(SENDS[own]), (own, tries)
                assert user_texts(owui, chat) == ["hi", "answer lost"]
    finally:
        ctx.set_offline(False)
        ctx.close()


@needs_offline
def test_a_send_the_server_could_not_take_says_so_and_goes_on_the_next_event(owui, pw):
    """ELI-713: the network is there, the server answers 503. The line does not blame the network; no try by itself; the app to
    the front: it goes, once."""
    chat, _ = new_chat(owui, "stub", "Chat Busy " + uuid.uuid4().hex[:6])
    ctx = chrome(pw)
    page = sign_in(ctx, owui)
    try:
        with sends_go(ctx, lambda r: r.fulfill(status=503, body="")) as tries:
            queued_offline(ctx, page, chat, "to a busy server")
            ctx.set_offline(False)
            page.wait_for_function(f"() => ({OUTBOX_LINE})()?.startsWith(\"The server didn't take it yet\")", timeout=WAIT_MS)
            page.wait_for_timeout(NOTHING_SENT_S * 1000)
            assert len(tries) == 1 and user_texts(owui, chat) == ["hi"], tries
        comes_to_the_front(page)
        wait_user_texts(owui, chat, ["hi", "to a busy server"])
        settled_none_sent(page, owui, chat, ["hi", "to a busy server"])
    finally:
        ctx.close()


@needs_offline
def test_a_refused_message_says_why_and_is_not_tried_again(owui, pw):
    """ELI-713: refused by the server, or its model gone: the reason on the screen, Edit, Copy and Delete, and no further try
    on any event. Copy copies it."""
    refused, _ = new_chat(owui, "stub", "Chat Refused " + uuid.uuid4().hex[:6])
    no_model, _ = new_chat(owui, "stub", "Chat No Model " + uuid.uuid4().hex[:6])
    me = api("/api/v1/auths/", token=owui)["id"]
    ctx = chrome(pw)
    ctx.grant_permissions(["clipboard-read", "clipboard-write"], origin=BASE)
    page = sign_in(ctx, owui)
    def stays(chat, text, why, tries, count):
        page.wait_for_function(f"(w) => ({OUTBOX_LINE})() === w", arg=why, timeout=WAIT_MS)
        for _ in range(2):
            comes_to_the_front(page)
            page.wait_for_timeout(NOTHING_SENT_S * 1000)
        assert len(tries) == count and user_texts(owui, chat) == ["hi"], tries
        item = page.locator(OUTBOX_ITEM)
        assert item.get_by_role("button").all_inner_texts() == ["Edit", "Copy", "Delete"]
        item.get_by_role("button", name="Copy").click()
        settled(page, "(t) => navigator.clipboard.readText().then((x) => x === t)", text)
    try:
        no = lambda r: r.fulfill(status=400, content_type="application/json", body=json.dumps({"detail": "Too long"}))
        with sends_go(ctx, no) as tries:
            queued_offline(ctx, page, refused, "not wanted")
            ctx.set_offline(False)
            stays(refused, "not wanted", "Not sent: the server refused it (Too long)", tries, 1)
            warm(page, no_model)
            page.evaluate(WAITING_ENTRY.replace("['stub']", "['gone-model']"), [me, no_model, "for a gone model", True])
            page.reload()
            stays(no_model, "for a gone model", "Not sent: this chat's model is no longer available", tries, 1)
    finally:
        ctx.close()


@needs_offline
def test_two_tabs_back_online_together_send_it_once(owui, browser):
    """The same waiting message in two tabs of the chat, both back online at once: one message."""
    ctx, page = browser
    page.bring_to_front()
    chat, _ = new_chat(owui, "stub", "Chat Two Tabs " + uuid.uuid4().hex[:6])
    warm(page, chat)
    other = ctx.new_page()
    try:
        other.goto(f"{BASE}/c/{chat}")
        other.locator("#chat-input").wait_for(timeout=WAIT_MS)
        ctx.set_offline(True)
        try:
            page.locator("#oc-offline").wait_for(timeout=WAIT_MS)
            send(page, "from two tabs")
            page.locator(OUTBOX_ITEM).first.wait_for(timeout=WAIT_MS)
            other.evaluate("() => window.dispatchEvent(new Event('offline'))")   # the other tab draws what waits, as on the event
            other.locator(OUTBOX_ITEM).first.wait_for(timeout=WAIT_MS)
        finally:
            ctx.set_offline(False)
        wait_user_texts(owui, chat, ["hi", "from two tabs"])
        for p in (page, other):
            settled_none_sent(p, owui, chat, ["hi", "from two tabs"])
    finally:
        other.close()


@needs_offline
def test_messages_waiting_in_another_chat_say_where_and_go_only_there(owui, browser):
    """A message waits in chat A; the page is on chat B when the network is back: a pill says how
    many wait and where; nothing is sent until A is open (from the pill), then once, in A."""
    ctx, page = browser
    page.bring_to_front()
    tag = uuid.uuid4().hex[:6]
    a, _ = new_chat(owui, "stub", "Chat Waiting " + tag)
    b, _ = new_chat(owui, "stub", "Chat Elsewhere " + tag)
    warm(page, b)
    warm(page, a)
    ctx.set_offline(True)
    try:
        page.locator("#oc-offline").wait_for(timeout=WAIT_MS)
        send(page, "waiting in A")
        page.locator(OUTBOX_ITEM).first.wait_for(timeout=WAIT_MS)
        page.goto("about:blank")   # the app is closed before the network is back
    finally:
        ctx.set_offline(False)
    page.goto(f"{BASE}/c/{b}")
    page.locator("#chat-input").wait_for(timeout=WAIT_MS)
    others = page.locator("#oc-outbox-elsewhere")
    others.wait_for(timeout=WAIT_MS)
    assert others.inner_text() == f"1 message waiting in Chat Waiting {tag}"
    shot(page, "outbox-elsewhere")
    assert user_texts(owui, a) == ["hi"] and user_texts(owui, b) == ["hi"]
    others.click()
    page.wait_for_url(f"**/c/{a}", timeout=WAIT_MS)
    wait_user_texts(owui, a, ["hi", "waiting in A"])
    settled_none_sent(page, owui, a, ["hi", "waiting in A"])
    assert user_texts(owui, b) == ["hi"]


@needs_offline
def test_a_waiting_message_whose_chat_was_deleted_stays_with_the_reason(owui, browser):
    """The chat is deleted while its message waits: back online, nothing is sent anywhere and the
    waiting message says why."""
    ctx, page = browser
    page.bring_to_front()
    chat, _ = new_chat(owui, "stub", "Chat Deleted " + uuid.uuid4().hex[:6])
    warm(page, chat)
    ctx.set_offline(True)
    try:
        page.locator("#oc-offline").wait_for(timeout=WAIT_MS)
        send(page, "to a chat that goes")
        page.locator(OUTBOX_ITEM).first.wait_for(timeout=WAIT_MS)
        req = urllib.request.Request(f"{OWUI}/api/v1/chats/{chat}", method="DELETE", headers={"Authorization": "Bearer " + live_token(owui)})
        urllib.request.urlopen(req, timeout=30).read()
    finally:
        ctx.set_offline(False)
    # Two places can say why, both keeping the message: the bubble above the box while the page is
    # on the chat, or the pill on another page (Open WebUI may leave a deleted chat for its home page).
    page.wait_for_function("""() => [...document.querySelectorAll('#oc-outbox .oc-outbox-item')].some((b) =>
        b.innerText.includes('no longer exists')) || !!document.getElementById('oc-outbox-elsewhere')?.innerText.includes('was deleted')""",
                           timeout=WAIT_MS)
    shot(page, "outbox-chat-gone")
    assert page.evaluate(OUTBOX_COUNT) == 1
    page.goto(BASE + "/")
    page.locator("#chat-input").wait_for(timeout=WAIT_MS)
    others = page.locator("#oc-outbox-elsewhere")
    page.wait_for_function("() => !!document.getElementById('oc-outbox-elsewhere')?.innerText.includes('was deleted')", timeout=WAIT_MS)
    others.click()
    page.wait_for_function("() => document.getElementById('chat-input')?.innerText.includes('to a chat that goes')", timeout=WAIT_MS)
    settled(page, f"() => ({OUTBOX_COUNT})().then((n) => n === 0)")
    page.evaluate("() => document.getElementById('chat-input').editor.commands.clearContent(true)")


WAITING_ENTRY = """([user, chat, text, auto]) => new Promise((ok, no) => { const r = indexedDB.open('oc-outbox', 1);
    r.onerror = () => no(r.error);
    r.onsuccess = () => { const t = r.result.transaction('entries', 'readwrite');
      t.objectStore('entries').put({uuid: crypto.randomUUID(), user, chat, parent: null, models: ['stub'], title: '', text, at: Date.now() - 864e5, ...(auto ? {auto} : {})});
      t.oncomplete = () => { r.result.close(); ok(true); }; }; })"""
STORED_TEXTS = """() => new Promise((ok, no) => { const r = indexedDB.open('oc-outbox', 1); r.onerror = () => no(r.error);
    r.onsuccess = () => { const g = r.result.transaction('entries').objectStore('entries').getAll();
      g.onsuccess = () => { r.result.close(); ok(g.result.map((x) => x.text).filter(Boolean)); }; }; })"""
NOTHING_SENT_S = 6   # several of the app's reads are answered in it, each a chance to send


@needs_offline
def test_a_waiting_message_never_brings_up_the_sign_in_page_and_goes_after_the_app_was_closed(owui, pw):
    """ELI-713 (Open WebUI 0.14.3): a message waits, the app is closed and opened again with the network back. The chat opens,
    not the sign-in page, and the message goes, once."""
    chat, _ = new_chat(owui, "stub", "Chat Closed " + uuid.uuid4().hex[:6])
    ctx = chrome(pw)
    page = sign_in(ctx, owui)
    try:
        warm(page, chat)
        ctx.set_offline(True)
        page.locator("#oc-offline").wait_for(timeout=WAIT_MS)
        send(page, "before closing")
        page.locator(OUTBOX_ITEM).first.wait_for(timeout=WAIT_MS)
        page.goto("about:blank")
        ctx.set_offline(False)
        page.goto(f"{BASE}/c/{chat}")
        page.locator("#chat-input").wait_for(timeout=WAIT_MS)
        wait_user_texts(owui, chat, ["hi", "before closing"])
        settled_none_sent(page, owui, chat, ["hi", "before closing"])
        assert "/auth" not in page.url
    finally:
        ctx.close()


@needs_offline
def test_messages_from_before_wait_for_the_person_and_unowned_ones_are_not_shown(owui, pw):
    """ELI-713: what an earlier version left on the device. With this account: shown in its chat with Send, Edit, Delete, and
    never sent by itself; Send sends it, once. With no account and its chat gone: not shown, not sent, not deleted."""
    chat, _ = new_chat(owui, "stub", "Chat Before " + uuid.uuid4().hex[:6])
    me = api("/api/v1/auths/", token=owui)["id"]
    ctx = chrome(pw)
    page = sign_in(ctx, owui)
    try:
        warm(page, chat)
        page.evaluate(WAITING_ENTRY, [me, chat, "days old", False])
        page.evaluate(WAITING_ENTRY, ["", str(uuid.uuid4()), "nobody's", False])   # its chat is gone: nobody can say whose
        page.reload()
        item = page.locator(OUTBOX_ITEM)
        item.first.wait_for(timeout=WAIT_MS)
        page.wait_for_timeout(NOTHING_SENT_S * 1000)
        assert item.count() == 1 and "days old" in item.inner_text(), item.all_inner_texts()
        assert [b for b in ("Send", "Edit", "Delete") if item.get_by_role("button", name=b).count() == 1] == ["Send", "Edit", "Delete"]
        assert user_texts(owui, chat) == ["hi"] and "/auth" not in page.url
        item.get_by_role("button", name="Send").click()
        wait_user_texts(owui, chat, ["hi", "days old"])
        page.locator(OUTBOX_ITEM).first.wait_for(state="detached", timeout=WAIT_MS)
        assert page.evaluate(STORED_TEXTS) == ["nobody's"]
    finally:
        ctx.close()


@needs_offline
@pytest.mark.skipif(not os.environ.get("E2E_RUN"), reason="set E2E_RUN=<run_dir> (stack.sh up) to turn the Worker's switch")
@pytest.mark.parametrize("how", ["by_itself", "by_hand", "by_hand_with_offline_off"])
def test_a_waiting_message_goes_once_when_open_webui_put_its_fetch_over_ours(owui, pw, how):
    """ELI-713: this script came while Open WebUI renewed its login, and Open WebUI's fetch went over ours. The message that
    waits goes once, as the outbox's own send (bound to its account), and is no longer kept on the device."""
    chat, _ = new_chat(owui, "stub", "Chat Over Ours " + uuid.uuid4().hex[:6])
    me = api("/api/v1/auths/", token=owui)["id"]
    ctx = chrome(pw)
    page = sign_in(ctx, owui)
    try:
        warm(page, chat)
        page.evaluate(WAITING_ENTRY, [me, chat, "a waiting one", how == "by_itself"])
        if how == "by_hand_with_offline_off":
            page = turned_off(ctx, page, False)
        past_this_script.leave(page)
        with sends_go(ctx, lambda r: r.fallback()) as tries:
            past_this_script.load(ctx, page, f"{BASE}/c/{chat}")
            page.locator("#chat-input").wait_for(timeout=WAIT_MS)
            if how != "by_itself":
                page.locator(OUTBOX_ITEM).get_by_role("button", name="Send").click()
            wait_user_texts_pumped(page, owui, chat, ["hi", "a waiting one"])
            settled_none_sent(page, owui, chat, ["hi", "a waiting one"])
            page.wait_for_timeout(NOTHING_SENT_S * 1000)
            assert user_texts(owui, chat) == ["hi", "a waiting one"]
            assert len(tries) == 1 and tries[0].endswith(SENDS[1]), tries
    finally:
        ctx.close()
        if how == "by_hand_with_offline_off":
            worker_offline("1")


STORED_OWNERS = """() => new Promise((ok, no) => { const r = indexedDB.open('oc-outbox', 1); r.onerror = () => no(r.error);
    r.onsuccess = () => { const g = r.result.transaction('entries').objectStore('entries').getAll();
      g.onsuccess = () => { r.result.close(); ok(g.result.filter((x) => x.text).map((x) => [x.text, x.user])); }; }; })"""


def plain_account():
    """A new account that is no admin: (its token, its id)."""
    cred = {"name": "E2E G", "email": f"g-{uuid.uuid4().hex[:8]}@e2e.example.com", "password": "e2e-pass-g"}
    token = api("/api/v1/auths/signup", cred)["token"]
    api("/api/v1/users/user/settings/update", {"ui": {"showChangelog": False}}, token)
    return token, api("/api/v1/auths/", token=token)["id"]


def stays_hidden(page, chat, text):
    """In its chat and on the home page: not shown, not pointed at, and still on the device with no account."""
    for path in (f"/c/{chat}", "/"):
        page.goto(BASE + path)
        page.wait_for_timeout(NOTHING_SENT_S * 1000)
        comes_to_the_front(page)
        page.wait_for_timeout(NOTHING_SENT_S * 1000)
        assert page.locator(OUTBOX_ITEM).count() == 0 and page.locator("#oc-outbox-elsewhere").count() == 0, path
        assert text not in page.locator("body").inner_text()
    assert page.evaluate(STORED_OWNERS) == [[text, ""]]


def chat_answers(ctx, chat, how):
    """Every read of that chat meets `how(route)`: the outbox's own and Open WebUI's, which can share one request (oc-sw.js
    session.reads). With only the outbox's own met, a shared one brought the server's real answer."""
    def meet(route):
        return how(route)
    ctx.route(f"**/api/v1/chats/{chat}", meet)
    return lambda: ctx.unroute(f"**/api/v1/chats/{chat}", meet)


def authors(change):
    """The server's own answer, with `change` made to each user message."""
    def how(route):
        res = route.fetch()
        body = res.json()
        for m in body["chat"]["history"]["messages"].values():
            if m["role"] == "user":
                change(m)
        route.fulfill(response=res, json=body)
    return how


@needs_offline
def test_an_unowned_message_shows_to_the_owner_of_its_chat_and_goes_only_on_a_tap(owui, pw):
    """ELI-713: kept with no account by the version before. The account signed in owns its chat: a pill says so elsewhere, it
    shows in the chat with Send, Edit, Copy, Delete, the account is saved with it, and it is sent by Send alone, once."""
    chat, _ = new_chat(owui, "stub", "Chat Stuck " + uuid.uuid4().hex[:6])
    me = api("/api/v1/auths/", token=owui)["id"]
    ctx = chrome(pw)
    page = sign_in(ctx, owui)
    try:
        page.goto(BASE + "/")
        page.locator("#chat-input").wait_for(timeout=WAIT_MS)
        page.evaluate(WAITING_ENTRY, ["", chat, "stuck since the cookie", False])
        page.reload()
        pill = page.locator("#oc-outbox-elsewhere")
        pill.wait_for(timeout=WAIT_MS)
        assert "1 message not sent in" in pill.inner_text()
        page.goto(f"{BASE}/c/{chat}")
        item = page.locator(OUTBOX_ITEM)
        item.first.wait_for(timeout=WAIT_MS)
        comes_to_the_front(page)
        page.wait_for_timeout(NOTHING_SENT_S * 1000)
        assert "stuck since the cookie" in item.inner_text() and page.evaluate(OUTBOX_LINE) == "Not sent yet"
        assert item.get_by_role("button").all_inner_texts() == ["Send", "Edit", "Copy", "Delete"]
        assert page.evaluate(STORED_OWNERS) == [["stuck since the cookie", me]]
        assert user_texts(owui, chat) == ["hi"]
        item.get_by_role("button", name="Send").click()
        wait_user_texts(owui, chat, ["hi", "stuck since the cookie"])
        settled_none_sent(page, owui, chat, ["hi", "stuck since the cookie"])
    finally:
        ctx.close()


@needs_offline
def test_an_unowned_message_is_hidden_from_another_account_and_from_one_that_can_only_read_the_chat(owui, pw):
    """ELI-713, on one device: the chat is another account's. Signed in is an account that cannot open it, then (another chat)
    an admin, who can read it: both see nothing. Its owner signs in after that, and sees it."""
    owner, owner_id = plain_account()
    stranger, _ = plain_account()
    chat, _ = new_chat(owner, "stub", "Chat Theirs " + uuid.uuid4().hex[:6])
    assert api(f"/api/v1/chats/{chat}", token=owui)["user_id"] == owner_id   # the admin does read it
    ctx = chrome(pw)
    page = sign_in(ctx, stranger)
    try:
        page.goto(BASE + "/")
        page.locator("#chat-input").wait_for(timeout=WAIT_MS)
        page.evaluate(WAITING_ENTRY, ["", chat, "not for you", False])
        stays_hidden(page, chat, "not for you")
        for token in (owui, owner):
            page.goto("about:blank")
            ctx.clear_cookies()
            page = sign_in(ctx, token)
            if token == owui:
                stays_hidden(page, chat, "not for you")
        page.goto(f"{BASE}/c/{chat}")
        page.locator(OUTBOX_ITEM).first.wait_for(timeout=WAIT_MS)
        assert page.evaluate(STORED_OWNERS) == [["not for you", owner_id]]
        assert user_texts(owner, chat) == ["hi"]
    finally:
        ctx.close()


@needs_offline
def test_an_unowned_message_stays_hidden_without_an_answer_or_with_another_writer_in_the_chat(owui, pw):
    """ELI-713: the server does not answer, or its answer has a user message by another account: hidden, kept, not sent. A user
    message with no author is no other account: it shows."""
    chat, _ = new_chat(owui, "stub", "Chat Doubt " + uuid.uuid4().hex[:6])
    me = api("/api/v1/auths/", token=owui)["id"]
    ctx = chrome(pw)
    page = sign_in(ctx, owui)
    try:
        page.goto(BASE + "/")
        page.locator("#chat-input").wait_for(timeout=WAIT_MS)
        page.evaluate(WAITING_ENTRY, ["", chat, "in doubt", False])
        for how in (lambda r: r.abort(SEND_FAILED_ON_NETWORK), lambda r: r.fulfill(status=503, body=""),
                    authors(lambda m: m.update(user_id=str(uuid.uuid4())))):
            undo = chat_answers(ctx, chat, how)
            stays_hidden(page, chat, "in doubt")
            undo()
        def nobody(m):
            m.pop("user_id", None)
            m.pop("user", None)
        undo = chat_answers(ctx, chat, authors(nobody))
        page.goto(f"{BASE}/c/{chat}")
        page.locator(OUTBOX_ITEM).first.wait_for(timeout=WAIT_MS)
        undo()
        assert page.evaluate(STORED_OWNERS) == [["in doubt", me]] and user_texts(owui, chat) == ["hi"]
    finally:
        ctx.close()


@needs_offline
def test_a_waiting_message_is_never_shown_to_or_sent_by_another_account(owui, pw):
    """ELI-713: a message waits for the first account; another one signs in on the same browser. It sees and sends nothing of
    it, and it is still there for the first account."""
    chat, _ = new_chat(owui, "stub", "Chat Mine " + uuid.uuid4().hex[:6])
    b_cred = {"name": "E2E D", "email": f"d-{uuid.uuid4().hex[:8]}@e2e.example.com", "password": "e2e-pass-d"}
    b_token = api("/api/v1/auths/signup", b_cred)["token"]
    api("/api/v1/users/user/settings/update", {"ui": {"showChangelog": False}}, b_token)
    ctx = chrome(pw)
    page = sign_in(ctx, owui)
    try:
        warm(page, chat)
        ctx.set_offline(True)
        page.locator("#oc-offline").wait_for(timeout=WAIT_MS)
        send(page, "only for the first account")
        page.locator(OUTBOX_ITEM).first.wait_for(timeout=WAIT_MS)
        page.goto("about:blank")
        ctx.set_offline(False)
        ctx.clear_cookies()   # the login changed without a sign-out in the app
        page = sign_in(ctx, b_token)
        page.goto(BASE + "/")
        page.locator("#chat-input").wait_for(timeout=WAIT_MS)
        page.wait_for_timeout(NOTHING_SENT_S * 1000)
        assert page.locator(OUTBOX_ITEM).count() == 0 and page.locator("#oc-outbox-elsewhere").count() == 0
        assert "only for the first" not in page.locator("body").inner_text()
        page.goto(f"{BASE}/c/{chat}")   # the very chat it waits in
        page.wait_for_timeout(NOTHING_SENT_S * 1000)
        assert page.locator(OUTBOX_ITEM).count() == 0 and "only for the first" not in page.locator("body").inner_text()
        assert user_texts(owui, chat) == ["hi"]
        assert page.evaluate(STORED_TEXTS) == ["only for the first account"]
        page.goto("about:blank")
        ctx.clear_cookies()
        page = sign_in(ctx, owui)   # the first account again: its message goes, once
        page.goto(f"{BASE}/c/{chat}")
        wait_user_texts(owui, chat, ["hi", "only for the first account"])
        settled_none_sent(page, owui, chat, ["hi", "only for the first account"])
    finally:
        ctx.close()


@needs_offline
def test_another_account_signs_in_on_the_open_page_and_sees_nothing_that_waits(owui, pw):
    """ELI-713: Open WebUI signs in without a load. From the sign-in on, a message waiting for the account before is not shown
    or pointed at in that page; it stays on the device for its own account."""
    chat, _ = new_chat(owui, "stub", "Chat Same Page " + uuid.uuid4().hex[:6])
    me = api("/api/v1/auths/", token=owui)["id"]
    b_token, _ = plain_account()
    cred = SIGNED_IN[b_token]["cred"]
    ctx = chrome(pw)
    page = sign_in(ctx, owui)
    try:
        warm(page, chat)
        page.evaluate(WAITING_ENTRY, [me, chat, "for the one before", False])
        page.reload()
        page.locator(OUTBOX_ITEM).first.wait_for(timeout=WAIT_MS)
        before_sign_in(cred["email"], lambda s: page.wait_for_timeout(s * 1000))
        assert page.evaluate(SIGN_IN_AGAIN, {k: cred[k] for k in ("email", "password")}) == 200
        gone = "() => !document.querySelector('#oc-outbox .oc-outbox-item') && !document.querySelector('#oc-outbox-elsewhere')"
        settled(page, gone)
        page.wait_for_timeout(NOTHING_SENT_S * 1000)
        assert page.evaluate(gone)
        assert page.evaluate(STORED_OWNERS) == [["for the one before", me]] and user_texts(owui, chat) == ["hi"]
    finally:
        ctx.close()


@needs_offline
def test_a_tab_left_open_sends_nothing_once_another_account_is_signed_in(owui, pw):
    """ELI-713: the first account's tab stays open, offline, with a message waiting, while the browser's login becomes another
    account's. Back online the tab sends nothing, stops showing the text, and it stays on the device for its own account."""
    chat, _ = new_chat(owui, "stub", "Chat Left Open " + uuid.uuid4().hex[:6])
    b_cred = {"name": "E2E E", "email": f"e-{uuid.uuid4().hex[:8]}@e2e.example.com", "password": "e2e-pass-e"}
    b_token = api("/api/v1/auths/signup", b_cred)["token"]
    api("/api/v1/users/user/settings/update", {"ui": {"showChangelog": False}}, b_token)
    other = chrome(pw)
    ctx = chrome(pw)
    page = sign_in(ctx, owui)
    try:
        sign_in(other, b_token)
        theirs = other.cookies(BASE)
        warm(page, chat)
        ctx.set_offline(True)
        page.locator("#oc-offline").wait_for(timeout=WAIT_MS)
        send(page, "from the tab left open")
        page.locator(OUTBOX_ITEM).first.wait_for(timeout=WAIT_MS)
        ctx.clear_cookies()
        ctx.add_cookies(theirs)
        ctx.set_offline(False)
        page.locator(OUTBOX_ITEM).first.wait_for(state="detached", timeout=WAIT_MS)
        page.wait_for_timeout(NOTHING_SENT_S * 1000)
        assert page.locator(OUTBOX_ITEM).count() == 0
        assert user_texts(owui, chat) == ["hi"]
        assert page.evaluate(STORED_TEXTS) == ["from the tab left open"]
    finally:
        other.close()
        ctx.close()


HOLD_KEPT_READ = """(chat) => { const f = window.fetch;   // what the outbox asks before it stores a text sent offline
    const go = new Promise((ok) => { window.ocE2eGo = ok; });
    window.fetch = async function (input, init) {
        const url = new URL(input instanceof Request ? input.url : String(input), location.href);
        if (url.pathname === '/api/v1/chats/' + chat && new Headers(init?.headers).get('x-oc-own') === '1') {
            window.ocE2eHeld = true; await go; }
        return f.call(this, input, init); }; }"""


@needs_offline
@pytest.mark.parametrize("way", ["fails_late", "sent_offline"])
def test_a_message_is_kept_for_the_account_that_wrote_it_whoever_is_signed_in_when_it_is_stored(owui, pw, way):
    """ELI-713: the first account sends; before the text is stored (the send still has no answer, or the chat's kept copy is
    still being read) another account signs in on the page. The text is the first account's: stored so,
    not shown to the other one, not sent by it."""
    chat, _ = new_chat(owui, "stub", "Chat Whose " + uuid.uuid4().hex[:6])
    me = api("/api/v1/auths/", token=owui)["id"]
    b_token, _ = plain_account()
    cred = SIGNED_IN[b_token]["cred"]
    ctx = chrome(pw)
    page = sign_in(ctx, owui)
    held = []
    try:
        warm(page, chat)
        with sends_go(ctx, held.append):
            if way == "sent_offline":
                ctx.set_offline(True)
                page.locator("#oc-offline").wait_for(timeout=WAIT_MS)
                page.evaluate(HOLD_KEPT_READ, chat)
                send(page, "text of the first one")
                until(page, "the kept copy was not read", lambda: page.evaluate("() => !!window.ocE2eHeld"))
                ctx.set_offline(False)
            else:
                send(page, "text of the first one")
                until(page, "nothing was sent", lambda: held)
            before_sign_in(cred["email"], lambda s: page.wait_for_timeout(s * 1000))
            assert page.evaluate(SIGN_IN_AGAIN, {k: cred[k] for k in ("email", "password")}) == 200
            page.wait_for_timeout(NOTHING_SENT_S * 1000)   # the page has asked who is signed in now
            if way == "sent_offline":
                page.evaluate("() => window.ocE2eGo()")
            else:
                held[0].abort(SEND_FAILED_ON_NETWORK)
            until(page, "the text was not stored", lambda: page.evaluate(STORED_OWNERS))
            page.wait_for_timeout(NOTHING_SENT_S * 1000)
            assert page.evaluate(STORED_OWNERS) == [["text of the first one", me]]
            assert page.locator(OUTBOX_ITEM).count() == 0 and page.locator("#oc-outbox-elsewhere").count() == 0
            assert len(held) == (0 if way == "sent_offline" else 1), [r.request.url for r in held]
        assert user_texts(owui, chat) == ["hi"]
    finally:
        ctx.close()


AT_THE_LAST_FRAME = """([text, what]) => { const f = window.requestAnimationFrame;   // the box holds the text, not clicked yet
    window.requestAnimationFrame = (cb) => f.call(window, (t) => {
        const box = document.getElementById('chat-input');
        const del = [...document.querySelectorAll('#oc-outbox .oc-outbox-item button')].find((b) => b.textContent === 'Delete');
        if (!window.ocE2eDone && del && box?.innerText.trim() === text) {
            window.ocE2eDone = true;
            if (what === 'delete') del.click(); else box.editor.commands.insertContentAt(box.editor.state.doc.content.size - 1, ' and mine');
        }
        cb(t); }); }"""


@needs_offline
@pytest.mark.parametrize("what", ["delete_while_read", "edit_while_read", "delete_at_the_last_frame", "typed_at_the_last_frame"])
def test_a_waiting_message_changed_just_before_it_goes_is_sent_as_it_is_now(owui, pw, what):
    """ELI-713: back online, the person deletes or edits the waiting message while the outbox still reads the chat, or in the
    last frames before its click, or types in the box then. Deleted: never sent. Edited: the new text goes, once. Typed: what
    is in the box is not the message, so nothing is sent with it, and what was typed stays."""
    chat, _ = new_chat(owui, "stub", "Chat Changed " + uuid.uuid4().hex[:6])
    ctx = chrome(pw)
    page = sign_in(ctx, owui)
    held, hold = [], [what.endswith("while_read")]
    def read(route):
        if hold[0] and route.request.method == "GET":
            return held.append(route)
        route.fallback()
    try:
        queued_offline(ctx, page, chat, "taken back")
        ctx.route("**/api/v1/chats/" + chat, read)
        if not hold[0]:
            page.evaluate(AT_THE_LAST_FRAME, ["taken back", what.split("_")[0]])
        with sends_go(ctx, lambda r: r.fallback()) as tries:
            ctx.set_offline(False)
            if hold[0]:
                until(page, "the chat was not read", lambda: held)
                page.locator(OUTBOX_ITEM).get_by_role("button", name="Delete" if what.startswith("delete") else "Edit").click()
                if what.startswith("edit"):
                    page.wait_for_function("() => document.getElementById('chat-input').innerText.trim() === 'taken back'", timeout=WAIT_MS)
                    page.keyboard.type(" and changed")
                    page.keyboard.press("Enter")
                hold[0] = False
                for r in held:
                    r.fallback()
            else:
                until(page, "the box never held the text", lambda: page.evaluate("() => !!window.ocE2eDone"))
            if what.startswith("edit"):
                wait_user_texts_pumped(page, owui, chat, ["hi", "taken back and changed"])
            page.wait_for_timeout(NOTHING_SENT_S * 1000)
            if what.startswith("typed"):
                assert tries == [] and user_texts(owui, chat) == ["hi"]
                assert page.evaluate(BOX_TEXT).strip() == "and mine" and page.evaluate(STORED_TEXTS) == ["taken back"]
                page.locator("#chat-input").click()
                page.keyboard.press("Control+a")
                page.keyboard.press("Delete")   # the box is free again: now it goes
                wait_user_texts_pumped(page, owui, chat, ["hi", "taken back"])
                page.wait_for_timeout(NOTHING_SENT_S * 1000)
            assert user_texts(owui, chat) == {"d": ["hi"], "e": ["hi", "taken back and changed"], "t": ["hi", "taken back"]}[what[0]]
            assert len(tries) == (0 if what.startswith("delete") else 1), tries
            assert page.evaluate(STORED_TEXTS) == [] and page.evaluate(BOX_TEXT).strip() == ""
    finally:
        ctx.close()


@needs_offline
@pytest.mark.parametrize("how", ["enter", "button", "enter_and_it_fails"])
def test_a_restored_draft_does_not_come_back_once_it_is_sent(owui, pw, how):
    """ELI-713: a draft put back in the box after a load, sent as it is (Enter, or the button): the box stays empty and no copy
    is left, also when the send fails and the message waits and goes by itself."""
    chat, _ = new_chat(owui, "stub", "Chat Draft Back " + uuid.uuid4().hex[:6])
    ctx = chrome(pw)
    page = sign_in(ctx, owui)
    fail = [how == "enter_and_it_fails"]
    def once(route):
        if fail[0]:
            fail[0] = False
            return route.abort(SEND_FAILED_ON_NETWORK)
        route.fallback()
    try:
        warm(page, chat)
        type_draft(page, chat, "a draft from before")
        page.goto("about:blank")
        page.goto(f"{BASE}/c/{chat}")
        page.wait_for_function("() => document.getElementById('chat-input')?.innerText.trim() === 'a draft from before'", timeout=WAIT_MS)
        page.wait_for_timeout(DRAFT_RESTORE_WAIT_MS)
        with sends_go(ctx, once):
            page.locator("#chat-input").focus()
            if how == "button":
                page.locator("#send-message-button").click()
            else:
                page.keyboard.press("Enter")
            wait_user_texts_pumped(page, owui, chat, ["hi", "a draft from before"])
            page.wait_for_timeout(NOTHING_SENT_S * 1000)
        assert page.evaluate(BOX_TEXT).strip() == "" and page.evaluate(DRAFT_COPIES) == []
        assert user_texts(owui, chat) == ["hi", "a draft from before"] and page.evaluate(STORED_TEXTS) == []
    finally:
        ctx.close()


@needs_offline
def test_a_draft_copy_follows_what_the_editor_does_without_an_input_event(owui, pw):
    """ELI-713: text pasted into the box, and all of it selected and deleted, change the box with no input event: the copy
    that outlives the tab has the pasted text, and goes with the deleted one (a load does not bring it back)."""
    chat, _ = new_chat(owui, "stub", "Chat Draft Paste " + uuid.uuid4().hex[:6])
    ctx = chrome(pw)
    page = sign_in(ctx, owui)
    ctx.grant_permissions(["clipboard-read", "clipboard-write"], origin=BASE)
    try:
        warm(page, chat)
        type_draft(page, chat, "cut and pasted")
        page.keyboard.press("Control+a")
        page.keyboard.press("Control+x")
        page.wait_for_function(f"(c) => !({COPY_OF})(c)", arg=chat, timeout=WAIT_MS)
        page.keyboard.press("Control+v")
        page.wait_for_function(COPY_OF, arg=chat, timeout=WAIT_MS)
        page.keyboard.press("Control+a")
        page.keyboard.press("Delete")
        page.wait_for_function(f"(c) => !({COPY_OF})(c)", arg=chat, timeout=WAIT_MS)
        page.reload()
        page.wait_for_function(BOX_TAKES_TEXT, timeout=WAIT_MS)
        page.wait_for_timeout(DRAFT_RESTORE_WAIT_MS)
        assert page.evaluate(BOX_TEXT).strip() == ""
    finally:
        ctx.close()


CHANGE_STORED = """(what) => new Promise((ok, no) => { const r = indexedDB.open('oc-outbox', 1); r.onerror = () => no(r.error);
    r.onsuccess = () => { const t = r.result.transaction('entries', 'readwrite'), s = t.objectStore('entries'), g = s.getAll();
      g.onsuccess = () => g.result.filter((x) => x.text).forEach((x) => (what === 'deleted' ? s.delete(x.uuid) : s.put({...x, user: 'another'})));
      t.oncomplete = () => { r.result.close(); ok(); }; }; })"""
STORED_WITH_TRIES = """() => new Promise((ok, no) => { const r = indexedDB.open('oc-outbox', 1); r.onerror = () => no(r.error);
    r.onsuccess = () => { const g = r.result.transaction('entries').objectStore('entries').getAll();
      g.onsuccess = () => { r.result.close(); ok(g.result.filter((x) => x.text).map((x) => [x.text, x.user, x.reason || '', (x.sentAs || []).length])); }; }; })"""
CHANGE_AFTER_THE_CLICK = f"""(what) => {{ const f = window.fetch, change = {CHANGE_STORED};   // before the outbox writes to its entry
    window.fetch = async function (input, init) {{
        if (String(input.url || input).includes('/api/chat/completions') && !window.ocE2eChanged) {{
            window.ocE2eChanged = true; await change(what); }}
        return f.call(this, input, init); }}; }}"""


@needs_offline
@pytest.mark.parametrize("what", ["deleted", "of_another_account"])
@pytest.mark.parametrize("when", ["while_claimed", "after_the_click"])
def test_a_stored_message_changed_during_a_wait_is_not_written_back(owui, pw, when, what):
    """ELI-713: a stored message is deleted, or becomes another account's, while the page waits: for the chat that says whose it
    is, or between the outbox's click and the request. What the page writes afterwards never brings it back or takes it over."""
    chat, _ = new_chat(owui, "stub", "Chat Not Back " + uuid.uuid4().hex[:6])
    ctx = chrome(pw)
    page = sign_in(ctx, owui)
    held, hold = [], [False]
    def read(route):
        if hold[0] and route.request.method == "GET":
            return held.append(route)
        route.fallback()
    try:
        if when == "while_claimed":
            warm(page, chat)
            page.evaluate(WAITING_ENTRY, ["", chat, "changed meanwhile", False])
            ctx.route("**/api/v1/chats/" + chat, read)
            hold[0] = True
            comes_to_the_front(page)
            until(page, "the chat was not read", lambda: held)
            page.evaluate(CHANGE_STORED, what)
            hold[0] = False
            for r in held:
                r.fallback()
            page.wait_for_timeout(NOTHING_SENT_S * 1000)
        else:
            queued_offline(ctx, page, chat, "changed meanwhile")
            page.evaluate(CHANGE_AFTER_THE_CLICK, what)
            with sends_go(ctx, lambda r: r.abort(SEND_FAILED_ON_NETWORK)) as tries:
                ctx.set_offline(False)
                until(page, "nothing was sent", lambda: tries)
                page.wait_for_timeout(NOTHING_SENT_S * 1000)
        assert page.evaluate(STORED_WITH_TRIES) == ([] if what == "deleted" else [["changed meanwhile", "another", "", 0]])
        assert page.locator(OUTBOX_ITEM).count() == 0 and user_texts(owui, chat) == ["hi"]
    finally:
        ctx.close()


HOLD_FRAMES = """() => { const f = window.requestAnimationFrame, waiting = [];   // no frame is drawn until ocE2eFrames()
    window.requestAnimationFrame = (cb) => waiting.push(cb);
    window.ocE2eFrames = () => { window.requestAnimationFrame = f; waiting.splice(0).forEach((cb) => f.call(window, cb)); }; }"""


@needs_offline
@pytest.mark.parametrize("enter", ["before_the_read_ends", "after_it"])
def test_keys_pressed_right_after_edit_reach_the_box_before_the_next_frame(owui, pw, enter):
    """ELI-713: Edit puts the waiting text in the box, and the person types on at once, before the page has drawn a frame (a slow
    device). Every key counts, and the message goes once as edited, whether the outbox's read of the chat has ended or not."""
    chat, _ = new_chat(owui, "stub", "Chat Edit Now " + uuid.uuid4().hex[:6])
    ctx = chrome(pw)
    page = sign_in(ctx, owui)
    held, hold = [], [True]
    def read(route):
        if hold[0] and route.request.method == "GET":
            return held.append(route)
        route.fallback()
    def let_go():
        hold[0] = False
        for r in held:
            r.fallback()
    try:
        queued_offline(ctx, page, chat, "taken back")
        ctx.route("**/api/v1/chats/" + chat, read)
        with sends_go(ctx, lambda r: r.fallback()) as tries:
            ctx.set_offline(False)
            until(page, "the chat was not read", lambda: held)
            page.evaluate(HOLD_FRAMES)
            page.locator(OUTBOX_ITEM).get_by_role("button", name="Edit").click()   # a real one: it takes the focus
            page.keyboard.type(" and changed")
            assert page.evaluate(BOX_TEXT).strip() == "taken back and changed"
            page.evaluate("() => window.ocE2eFrames()")
            if enter == "after_it":
                let_go()
                page.wait_for_timeout(NOTHING_SENT_S * 1000)
                assert tries == []
            page.keyboard.press("Enter")
            if hold[0]:
                until(page, "nothing was sent", lambda: tries)
                let_go()
            wait_user_texts_pumped(page, owui, chat, ["hi", "taken back and changed"])
            page.wait_for_timeout(NOTHING_SENT_S * 1000)
            assert user_texts(owui, chat) == ["hi", "taken back and changed"] and len(tries) == 1, tries
            assert page.evaluate(STORED_TEXTS) == [] and page.evaluate(BOX_TEXT).strip() == ""
    finally:
        ctx.close()


KEY_GAP_MS = 70   # a person typing at a normal speed


@needs_offline
@pytest.mark.parametrize("when", ["fails_at_once", "fails_later", "starts_over"])
def test_what_the_person_types_after_a_failed_send_is_never_lost(owui, pw, when):
    """ELI-713: a send fails, at once or while the next message is being written; the person types on. Every key stays in the
    box, the page is not loaded while there is text in it or it is being typed in (also when all of it is deleted and begun
    again), and the failed message goes once when the box is empty."""
    chat, _ = new_chat(owui, "stub", "Chat Writing " + uuid.uuid4().hex[:6])
    ctx = chrome(pw)
    page = sign_in(ctx, owui)
    held, loads = [], []
    def first_fails(route):
        if held:
            return route.fallback()
        held.append(route)
        if when != "fails_later":
            route.abort(SEND_FAILED_ON_NETWORK)
    def write(text):
        for key in text:
            page.keyboard.type(key)
            page.wait_for_timeout(KEY_GAP_MS)
    try:
        warm(page, chat)
        page.on("load", lambda *_: loads.append(1))
        with sends_go(ctx, first_fails) as tries:
            send(page, "the first one")
            until(page, "nothing was sent", lambda: held)
            page.locator("#chat-input").focus()
            if when == "starts_over":
                write("no")
                for _ in "no":
                    page.keyboard.press("Backspace")
            write("the next one, ")
            if when == "fails_later":
                held[0].abort(SEND_FAILED_ON_NETWORK)
            write("typed while the app works")
            page.wait_for_timeout(NOTHING_SENT_S * 1000)
            assert page.evaluate(BOX_TEXT).strip() == "the next one, typed while the app works"
            assert loads == [] and len(tries) == 1 and page.evaluate(STORED_TEXTS) == ["the first one"]
            page.keyboard.press("Control+a")
            page.keyboard.press("Delete")
            wait_user_texts_pumped(page, owui, chat, ["hi", "the first one"])
            page.wait_for_timeout(NOTHING_SENT_S * 1000)
            assert user_texts(owui, chat) == ["hi", "the first one"] and page.evaluate(STORED_TEXTS) == []
            assert len(tries) == 2 and len(loads) == 1, (tries, loads)
    finally:
        ctx.close()


@needs_offline
def test_an_account_that_changes_between_the_check_and_the_send_sends_nothing(owui, pw):
    """ELI-713: our script has checked the account and the chat, and only then another tab signs another account in. The send
    is refused by the Worker, which checks the account with the very cookie the send came with; nothing goes to Open WebUI's
    own send, and the text stays on the device for its account."""
    chat, _ = new_chat(owui, "stub", "Chat Swapped " + uuid.uuid4().hex[:6])
    b_cred = {"name": "E2E F", "email": f"f-{uuid.uuid4().hex[:8]}@e2e.example.com", "password": "e2e-pass-f"}
    b_token = api("/api/v1/auths/signup", b_cred)["token"]
    other, ctx = chrome(pw), chrome(pw)
    page = sign_in(ctx, owui)
    seen, sends = [], []
    try:
        sign_in(other, b_token)
        theirs = other.cookies(BASE)
        warm(page, chat)
        ctx.set_offline(True)
        page.locator("#oc-offline").wait_for(timeout=WAIT_MS)
        send(page, "checked, then swapped")
        page.locator(OUTBOX_ITEM).first.wait_for(timeout=WAIT_MS)
        # The models are read last, after the account and the chat were checked: the login changes there.
        def swap(route):
            if not seen and checked[0]:
                models = route.fetch()   # still the first account's: the models are no reason to stop
                ctx.clear_cookies()
                ctx.add_cookies(theirs)
                seen.append(1)
                return route.fulfill(response=models)
            route.fallback()
        checked = [False]
        ctx.on("response", lambda r: checked.__setitem__(0, True) if r.url.endswith("/api/v1/chats/" + chat) and r.request.headers.get("x-oc-own") == "fresh" else None)
        ctx.route("**/api/models", swap)
        ctx.on("request", lambda r: sends.append(r.url) if r.method == "POST" and r.url.endswith(("/api/chat/completions", "/oc-push-state")) else None)
        answers = []
        ctx.on("response", lambda r: answers.append(r.status) if r.url.endswith("/oc-push-state") and r.request.headers.get("x-oc-send") else None)
        ctx.set_offline(False)
        end = time.time() + WAIT_MS / 1000
        while not answers and time.time() < end:
            page.wait_for_timeout(200)
        page.wait_for_timeout(NOTHING_SENT_S * 1000)
        assert seen, 'the login never changed'
        assert answers == [403] and not [u for u in sends if u.endswith("/api/chat/completions")], (answers, sends)
        comes_to_the_front(page)   # and no further try
        page.wait_for_timeout(NOTHING_SENT_S * 1000)
        assert answers == [403] and page.locator(OUTBOX_ITEM).count() == 0
        assert user_texts(owui, chat) == ["hi"]
        assert page.evaluate(STORED_TEXTS) == ["checked, then swapped"]
    finally:
        other.close()
        ctx.close()


def notified_device(pw, token):
    """A browser of its own, signed in, with this device's notifications on: (context, page, its push address)."""
    ctx = chrome(pw)
    page = sign_in(ctx, token)
    page.goto(BASE + "/")
    ready(page)
    allow_notifications(ctx)
    page.bring_to_front()
    enable_here(page)
    assert device_on(page)
    return ctx, page, page.evaluate(ENDPOINT)


def test_notifications_stay_on_when_the_app_opens_with_a_login_to_renew(owui, pw):
    """ELI-713: the 15-minute cookie is gone, the session is not (a phone that slept). The app opened again, more than once and
    on the sign-in address too: this device keeps its push address, here and on the server."""
    ctx, page, endpoint = notified_device(pw, owui)
    try:
        for path in ("/", "/", "/auth"):
            page.goto("about:blank")
            ctx.clear_cookies(name="token")
            page.goto(BASE + path)
            page.locator("#chat-input").wait_for(timeout=WAIT_MS)
            page.wait_for_timeout(NOTHING_SENT_S * 1000)
            assert page.evaluate(ENDPOINT) == endpoint, path
            assert device_on(page)
    finally:
        ctx.close()


def test_notifications_go_off_when_the_session_has_ended(owui, pw):
    """The session is over without a sign-out in the app (ended on the server, or its cookies gone): the app opens on the
    sign-in page, and this device's push address goes."""
    ctx, page, endpoint = notified_device(pw, owui)
    try:
        page.goto("about:blank")
        ctx.clear_cookies()
        page.goto(BASE + "/")
        page.locator("#email").wait_for(timeout=WAIT_MS)
        end = time.time() + WAIT_MS / 1000
        while page.evaluate(ENDPOINT):
            assert time.time() < end, "still subscribed"
            page.wait_for_timeout(200)
    finally:
        ctx.close()


def test_a_lost_push_address_is_made_again_when_the_app_opens(owui, pw):
    """ELI-713: the push service said the address is gone (410), so the server dropped it, and the browser has none. The app
    opened again, notifications still allowed and the same account signed in: on again, without a tap."""
    ctx, page, endpoint = notified_device(pw, owui)
    try:
        v = state(token_of(page))
        put_state(owui, {"gone": json.dumps([fingerprint(endpoint)]), "subscriptions": json.dumps(
            [x for x in json.loads(v["subscriptions"]) if x["endpoint"] != endpoint])})
        page.evaluate("async () => (await (await navigator.serviceWorker.getRegistration('/')).pushManager.getSubscription()).unsubscribe()")
        page.goto(BASE + "/")
        assert ready(page) == "saved" and device_on(page)
        assert page.evaluate(ENDPOINT) not in (None, endpoint)
    finally:
        ctx.close()


def test_a_device_nobody_can_say_was_wanted_is_offered_and_not_turned_on(owui, pw):
    """ELI-713, a device as the version before leaves it: allowed in the browser, no address, a sign-out mark that may have
    been a false one. Nothing is turned on by itself; "Enable notifications" shows, and a tap turns them on."""
    ctx, page, _ = notified_device(pw, owui)
    try:
        page.evaluate("""async () => { await (await (await navigator.serviceWorker.getRegistration('/')).pushManager.getSubscription()).unsubscribe();
            localStorage.removeItem('ocPushWanted'); localStorage.setItem('ocPushUser', '');
            await (await caches.open('oc-push-signed-out')).put('/logout/before', new Response('')); }""")
        page.goto(BASE + "/")
        assert ready(page) == "needs-enable"
        bar = page.locator("#oc-push-offer")
        bar.wait_for(timeout=WAIT_MS)
        assert page.evaluate(ENDPOINT) is None
        bar.get_by_role("button", name="Enable notifications").click()
        page.wait_for_function("() => window.ocPushState === 'saved'", timeout=WAIT_MS)
        assert device_on(page)
    finally:
        ctx.close()


def test_another_account_signed_in_ends_the_first_ones_notifications_here(owui, pw):
    """The browser's login becomes another account's without a sign-out in the app: the first one's push address goes, and
    nothing is turned on for the second."""
    ctx, page, _ = notified_device(pw, owui)
    other = chrome(pw)
    try:
        token, _ = plain_account()
        sign_in(other, token)
        page.goto("about:blank")
        ctx.clear_cookies()
        ctx.add_cookies(other.cookies(BASE))
        page.goto(BASE + "/")
        assert ready(page) == "needs-enable"
        page.wait_for_timeout(NOTHING_SENT_S * 1000)
        assert page.evaluate(ENDPOINT) is None
        assert json.loads(state(token).get("subscriptions") or "[]") == []
    finally:
        other.close()
        ctx.close()


@needs_offline
def test_a_waiting_message_goes_when_the_app_opens_with_a_login_to_renew(owui, pw):
    """ELI-713: a message waits, the app is closed for longer than the 15-minute cookie lives. Opened again, our own account
    check may be answered 401 before Open WebUI has renewed the login: the message still goes, once."""
    chat, _ = new_chat(owui, "stub", "Chat Long Sleep " + uuid.uuid4().hex[:6])
    ctx = chrome(pw)
    page = sign_in(ctx, owui)
    try:
        warm(page, chat)
        ctx.set_offline(True)
        page.locator("#oc-offline").wait_for(timeout=WAIT_MS)
        send(page, "before the long sleep")
        page.locator(OUTBOX_ITEM).first.wait_for(timeout=WAIT_MS)
        page.goto("about:blank")
        ctx.clear_cookies(name="token")
        ctx.set_offline(False)
        page.goto(f"{BASE}/c/{chat}")
        page.locator("#chat-input").wait_for(timeout=WAIT_MS)
        wait_user_texts(owui, chat, ["hi", "before the long sleep"])
        settled_none_sent(page, owui, chat, ["hi", "before the long sleep"])
        assert "/auth" not in page.url
    finally:
        ctx.close()


@needs_offline
def test_a_login_that_ran_out_is_renewed_when_a_chat_is_opened(owui, pw):
    """ELI-713: the 15-minute cookie is gone, the session is not (a phone that slept). Opening a chat renews it: the chat opens,
    not the sign-in page and not Open WebUI's home."""
    chat, answer = new_chat(owui, "stub", "Chat Slept " + uuid.uuid4().hex[:6])
    say(owui, chat, answer, "after the sleep")
    other, _ = new_chat(owui, "stub", "Chat Awake " + uuid.uuid4().hex[:6])
    ctx = chrome(pw)
    page = sign_in(ctx, owui)
    try:
        warm(page, other)
        link = sidebar_link(page, chat)
        ctx.clear_cookies(name="token")
        link.click()
        page.get_by_text("after the sleep").first.wait_for(timeout=WAIT_MS)
        assert page.url.endswith("/c/" + chat)
    finally:
        ctx.close()


@needs_offline
def test_a_new_chat_offline_is_not_taken_and_the_text_stays(owui, browser):
    """Offline on a new chat (no chat yet): Send says why and the text stays in the box."""
    ctx, page = browser
    page.bring_to_front()
    chat, _ = new_chat(owui, "stub", "Chat Before New")
    warm(page, chat)
    page.goto(BASE + "/")
    page.locator("#chat-input").wait_for(timeout=WAIT_MS)
    before = page.evaluate(OUTBOX_COUNT)
    ctx.set_offline(True)
    try:
        page.locator("#oc-offline").wait_for(timeout=WAIT_MS)
        send(page, "a new chat offline")
        page.locator(NOTICE).wait_for(timeout=WAIT_MS)
        assert "new chat needs the network" in page.locator(NOTICE).inner_text()
        assert "a new chat offline" in page.locator("#chat-input").inner_text()
        assert page.evaluate(OUTBOX_COUNT) == before
    finally:
        ctx.set_offline(False)
    page.evaluate("() => document.getElementById('chat-input').editor.commands.clearContent(true)")


@needs_offline
def test_a_browser_that_keeps_nothing_sends_as_open_webui_does_and_says_so(owui, pw):
    """No IndexedDB (private mode, no storage): Send is left to Open WebUI, the offline pill says a
    send fails, and the text is not lost silently (Open WebUI shows the failed message)."""
    chat, _ = new_chat(owui, "stub", "Chat No Storage")
    ctx, page = own_chrome(pw, owui)
    ctx.add_init_script("indexedDB.open = () => { throw new DOMException('no storage', 'InvalidStateError'); };")
    try:
        warm(page, chat)
        ctx.set_offline(True)
        try:
            pill = page.locator("#oc-offline")
            pill.wait_for(timeout=WAIT_MS)
            page.wait_for_function("() => document.getElementById('oc-offline')?.innerText.includes('keep messages')", timeout=WAIT_MS)
            send(page, "no storage here")
            page.locator(".user-message", has_text="no storage here").wait_for(timeout=WAIT_MS)
            assert page.locator(OUTBOX_ITEM).count() == 0
        finally:
            ctx.set_offline(False)
    finally:
        ctx.close()


def test_a_reconnecting_socket_with_http_up_sends_at_once(owui, pw):
    """The socket never comes up while HTTP works ("reconnecting"): that is not offline. Send goes
    to the server at once and nothing waits."""
    chat, _ = new_chat(owui, "stub", "Chat Socket Down " + uuid.uuid4().hex[:6])
    ctx, page = own_chrome(pw, owui)
    try:
        warm(page, chat)
        ctx.route_web_socket("**/ws/socket.io/**", lambda ws: None)   # connects, the server never speaks
        page.reload()
        page.locator("#chat-input").wait_for(timeout=WAIT_MS)
        send(page, "socket down, http up")
        wait_user_texts(owui, chat, ["hi", "socket down, http up"])
        assert page.locator(OUTBOX_ITEM).count() == 0
        assert page.evaluate(OUTBOX_COUNT) in (0, -1)
    finally:
        ctx.close()


# --- Channel messages (ELI-548): two users, each with a subscribed device (own Chrome profile) ---

CHANNEL_TEXT = "SECRET-CHANNEL-TEXT"
SENDER_NAME = "E2E"   # the admin of the stack, who sends


def signed_up(name):
    """A new plain user: (token, id)."""
    r = api("/api/v1/auths/signup", {"name": name, "email": f"{name.lower()}-{uuid.uuid4().hex[:8]}@e2e.example.com",
                                     "password": "e2e-pass-2"})
    return r["token"], r["id"]


def enabled_device(pw, token):
    """A Chrome profile signed in as `token` with notifications allowed and this device subscribed."""
    ctx, page = own_chrome(pw, token)
    ctx.add_init_script(DECISIONS)
    ctx.add_init_script(KEEP_SOCKETS)   # in_channel_rooms
    page.goto(BASE + "/")
    assert ready(page) == "no-permission"
    ctx.grant_permissions(["notifications"], origin=BASE)
    ctx.new_cdp_session(ctx.new_page()).send("Browser.setPermission", {
        "permission": {"name": "push", "userVisibleOnly": True}, "setting": "granted", "origin": BASE})
    page.bring_to_front()
    enable_here(page)
    push_connection_live(ctx, BASE)
    return ctx, page


def post(token, channel, content):
    return api(f"/api/v1/channels/{channel}/messages/post", {"content": content}, token)


# Open WebUI publishes `channel.message` only for a member with no live socket session: a page connects
# its socket to every one of its user's channels (socket/main.py `connect`), open or not, in front or not.
# So a device is "away" here by parking its page on a file of the site: the service worker still runs, no
# Open WebUI socket is open, and the shown notifications are read from the registration.
PARKED = "/manifest.json"
ALL_DEVICES = []   # the pages of `pair`, for a failure's report


# Open WebUI publishes a channel message for no member whose socket is in the channel's room (channels.py
# send_notification, get_user_ids_from_room). Its page joins them with "user-join" on connect, which asks no answer; the
# same event with an ack id is answered once the server has put the socket in every room of the user's channels.
JOIN_ACK = 7041   # an ack id of this test's own, far above the page's (socket.io counts them from 0)
JOIN_ROOMS = f"""(token) => {{ const w = window.ocTestSockets.find((s) => s.readyState === WebSocket.OPEN && s.ocConnected);
    w.addEventListener('message', (e) => {{ if (String(e.data).startsWith('{SIO_ACK}{JOIN_ACK}')) window.ocInRooms = true; }});
    w.send('{SIO_EVENT}{JOIN_ACK}' + JSON.stringify(['user-join', {{auth: {{token}}}}])); }}"""


def in_channel_rooms(page, token):
    """Waits until the page's socket is in its user's channel rooms: from then on Open WebUI counts that user as there."""
    page.wait_for_function("() => (window.ocTestSockets || []).some((s) => s.readyState === WebSocket.OPEN && s.ocConnected)",
                           timeout=WAIT_MS)
    page.evaluate("() => { window.ocInRooms = false; }")
    page.evaluate(JOIN_ROOMS, token)
    page.wait_for_function("() => window.ocInRooms === true", timeout=WAIT_MS)


def park(ctx, page):
    """The page away from Open WebUI and off the screen (another tab in front: the worker shows a
    notification only when no Open WebUI window is in front)."""
    page.goto(BASE + PARKED)
    return behind(ctx, page)


def shown(page):
    return page.evaluate(NOTES)


# Before the diagnostics open tabs of their own: what the worker did with each push, and what it decides by.
WORKER_SAID = """async () => ({decided: (window.ocPushSeen || []).map((d) => [d.shown, d.payload.chat_id || d.payload.channel_id]),
    marks: await caches.open('oc-push-signed-out').then((c) => c.keys()).then((ks) => ks.length),
    focused: document.hasFocus(), visible: document.visibilityState})"""


SHOWN_FOR = """([tag, n]) => (window.ocPushSeen || []).filter((d) => d.shown &&
    (d.payload.channel_id ? 'channel-' + d.payload.channel_id : 'chat-' + d.payload.chat_id) === tag).length > n"""
WAITED_FOR = collections.Counter()   # (page, tag) -> how many of its notifications wait_shown has returned


def wait_shown(page, tag):
    """Waits until the worker has shown the next notification with this tag; returns it. The list is asked for only then:
    desktop Chrome drops a notification from its list when it is asked while that one is being shown (ELI-721)."""
    try:
        page.wait_for_function(SHOWN_FOR, arg=[tag, WAITED_FOR[page, tag]], timeout=PUSH_WAIT_MS, polling=STATE_POLL_S * 1000)
        WAITED_FOR[page, tag] += 1
        why = "shown by the worker, then missing from the list"
    except PlaywrightTimeout:
        why = "never shown by the worker"
    told = time.time()
    found = [n for n in shown(page) if n["tag"] == tag]
    if found and why.startswith("shown"):
        return found[0]
    print(f"{why}; the wait for the worker ended at {told:.3f}, the list was asked for right after, answered by {time.time():.3f}")
    print("the worker's decisions here (none: it never got the push, or a sign-out mark stopped it):", json.dumps(page.evaluate(WORKER_SAID)))
    print(push_diagnostics(page))
    print("shown now:", json.dumps(shown(page)))
    for other in ALL_DEVICES:
        if other is not page:
            print("another device shows:", json.dumps(shown(other)), "| its subscription:", fingerprint(other.evaluate(ENDPOINT)))
    raise AssertionError(f"no notification tagged {tag}: {why}")


def channel_notes(page):
    return [n for n in shown(page) if n["tag"].startswith("channel-")]


def channel_decisions(page):
    return page.evaluate("() => window.ocPushSeen.filter(d => d.payload.channel_id).map(d => d.payload.message_id)")


@pytest.fixture(scope="module")
def pair(owui, pw, push_service):
    """Two users (the stack's admin `E2E` and `Bea`), each with a subscribed device; Open WebUI told to
    publish channel events (ui.enable_user_webhooks) and to have channels on."""
    cfg = api("/api/v1/auths/admin/config", token=owui)
    api("/api/v1/auths/admin/config", {**cfg, "ENABLE_CHANNELS": True, "ENABLE_USER_WEBHOOKS": True}, owui)
    bea, bea_id = signed_up("Bea")
    # A plain user may use the stub model (the chat replies that serve as barriers for Bea).
    try:
        api("/api/v1/models/create", {"id": "stub", "name": "Stub", "meta": {}, "params": {}, "is_active": True,
                                      "access_grants": [{"principal_type": "user", "principal_id": "*", "permission": "read"}]}, owui)
    except urllib.error.HTTPError:
        pass   # made by an earlier run of this stack
    a = enabled_device(pw, owui)
    b = enabled_device(pw, bea)
    ALL_DEVICES[:] = [a[1], b[1]]
    yield a, b, bea, bea_id
    a[0].close()
    b[0].close()


def test_channel_messages_push_the_other_members_with_no_text_and_open_the_channel(owui, pair):
    (a_ctx, a_page), (b_ctx, b_page), bea, bea_id = pair
    name = api("/api/v1/auths/", token=owui)["name"]
    park(a_ctx, a_page)   # both away, as two phones with Open WebUI closed
    park(b_ctx, b_page)
    # A group channel: Bea gets one, titled by the channel, no text, opening the channel; the sender gets none.
    made = api("/api/v1/channels/create", {"name": "Japan", "type": "group", "user_ids": [bea_id]}, owui)
    group, title = made["id"], "#" + made["name"]   # Open WebUI keeps a group channel's name lower case
    post(owui, group, f"{CHANNEL_TEXT} first")
    n = wait_shown(b_page, f"channel-{group}")
    assert (n["title"], n["body"], n["url"]) == (title, "New message", f"/channels/{group}"), n
    assert CHANNEL_TEXT not in json.dumps(shown(b_page))
    # The sender's device: a chat reply that follows is the barrier; no channel notification came before it.
    chat, msg = new_chat(owui, "stub", "Barrier A")
    reply(owui, "stub", chat, msg)
    wait_shown(a_page, f"chat-{chat}")
    assert channel_notes(a_page) == []

    # A DM has no name: the sender's name is the title.
    dm = api("/api/v1/channels/create", {"type": "dm", "user_ids": [bea_id]}, owui)["id"]
    post(owui, dm, "psst")
    n = wait_shown(b_page, f"channel-{dm}")
    assert (n["title"], n["url"]) == (name, f"/channels/{dm}"), n

    # Muted in Open WebUI: a plain message sends nothing; the @mention of Bea does, once (a second
    # push in the channel would stack: its title would count "2 new messages").
    b_page.evaluate(CLEAR)
    api(f"/api/v1/channels/{group}/members/mute", {"is_channel_muted": True}, bea)
    post(owui, group, "plain, while muted")
    post(owui, group, f"hey <@U:{bea_id}|Bea> a mention")
    n = wait_shown(b_page, f"channel-{group}")
    assert n["title"] == title, n
    api(f"/api/v1/channels/{group}/members/mute", {"is_channel_muted": False}, bea)

    # With Open WebUI open and connected on the device, Open WebUI publishes nothing; opening the
    # channel closes its notification.
    b_page.goto(f"{BASE}/channels/{group}")
    b_page.bring_to_front()
    settled(b_page, "async () => !(await (await navigator.serviceWorker.ready).getNotifications({tag: 'channel-%s'})).length" % group)
    in_channel_rooms(b_page, bea)
    before = channel_decisions(b_page)   # the tab's log keeps the earlier ones (DECISIONS)
    post(owui, group, "while it is open")
    b_chat, b_msg = new_chat(bea, "stub", "Barrier open")
    reply(bea, "stub", b_chat, b_msg)
    seen_for(b_page, b_chat)
    assert channel_decisions(b_page) == before
    assert channel_notes(b_page) == []

    # The kill switch (valve CHANNEL_PUSH): nothing for a channel; a reply to a chat still notifies.
    park(b_ctx, b_page)
    b_page.evaluate(CLEAR)
    api("/api/v1/functions/id/web_push/valves/update",
        {"VAPID_PRIVATE_KEY_FILE": "/mnt/keys/vapid_private.pem", "VAPID_SUBJECT": "mailto:e2e@example.com", "CHANNEL_PUSH": False}, owui)
    try:
        post(owui, dm, "while the switch is off")
        b_chat, b_msg = new_chat(bea, "stub", "Barrier switch")
        reply(bea, "stub", b_chat, b_msg)
        wait_shown(b_page, f"chat-{b_chat}")
        assert channel_notes(b_page) == []
    finally:
        api("/api/v1/functions/id/web_push/valves/update",
            {"VAPID_PRIVATE_KEY_FILE": "/mnt/keys/vapid_private.pem", "VAPID_SUBJECT": "mailto:e2e@example.com"}, owui)


# ELI-584: a chat that got a message while it was away is on the new copy soon after the open, never stuck on the kept
# one for the 8 s of the hard stop (Open WebUI 0.13.5 can skip its second read of the chat after a quick switch).
FRESH_DEADLINE_MS = 5000   # the grace of the page script (1.5 s) and a reload, well under the 8 s hard stop


# quick=0 is the repro: red on main (the kept copy stays for the 8 s of the hard stop), green with the fix. quick=1 and 3 are
# regression guards, not repros: after quick switches Open WebUI reads the chat again, so they pass on main too (3 runs).
@needs_chats
@pytest.mark.parametrize("quick", [pytest.param(0, id="repro"), pytest.param(1, id="guard-1-switch"),
                                   pytest.param(3, id="guard-3-switches")])
def test_a_chat_with_a_new_message_since_is_not_left_on_the_kept_copy(owui, pw, quick):
    token = owui
    ctx = chrome(pw)
    sign_in(ctx, token)
    page = ctx.pages[0] if ctx.pages else ctx.new_page()
    a, a_msg = new_chat(token, "stub", "Chat Fresh A")
    b, b_msg = new_chat(token, "stub", "Chat Fresh B")
    say(token, a, a_msg, "OLD-A")
    say(token, b, b_msg, "REPLY-B")
    for attempt in range(2):
        try:
            warm_kept(page, a)
            warm_kept(page, b)
            break
        except PlaywrightError as ex:
            # warm()'s second load of a chat is sometimes followed by one more navigation 40 ms later (also on main, without
            # this change), which destroys the page's context under settled(): the warm-up goes again, once.
            if attempt or "Execution context was destroyed" not in str(ex):
                raise
    page.goto(f"{BASE}/c/{a}")
    sidebar_link(page, b)
    sidebar_link(page, a)
    go = "(c) => document.querySelector(`a[href=\"/c/${c}\"]`).click()"
    page.evaluate(go, b)
    page.wait_for_function("(c) => location.pathname === '/c/' + c", arg=b, timeout=WAIT_MS)
    say(token, a, a_msg, "NEW-A")   # arrives while A is not open
    for _ in range(quick):
        page.evaluate(go, a)
        page.evaluate(go, b)
    page.evaluate(go, a)
    text = "() => document.body?.innerText || ''"
    page.wait_for_function("() => (document.body?.innerText || '').includes('NEW-A') && !document.getElementById('oc-updating')",
                           timeout=FRESH_DEADLINE_MS)
    assert "OLD-A" not in page.evaluate(text)
    ctx.close()
