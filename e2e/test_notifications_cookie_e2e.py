"""Notifications with Open WebUI's cookie sign-in (0.14.2+): real Google Chrome, the real push service, the Cloudflare
Worker example under `wrangler dev`, a throwaway Open WebUI 0.14.3, signed in with its own form.

    e2e/stack.sh up <run_dir> <openclaw_pipe.py build>
    E2E_RUN=<run_dir> WEB_PUSH_E2E=1 xvfb-run -a uv run --with playwright==1.64.0 --with pytest pytest -q e2e/test_notifications_cookie_e2e.py
    e2e/stack.sh down <run_dir>
"""
import collections
import contextlib
import hashlib
import json
import os
import re
import subprocess
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

import past_this_script
import profiles
import pytest

if not os.environ.get("WEB_PUSH_E2E"):
    pytest.skip("set WEB_PUSH_E2E=1 with e2e/stack.sh up", allow_module_level=True)
from playwright.sync_api import Error as PlaywrightError, sync_playwright  # noqa: E402

OWUI = os.environ.get("E2E_OWUI", "http://127.0.0.1:18780")
BASE = os.environ.get("E2E_BASE", "http://localhost:18787")   # the Worker
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
CHROME = os.environ.get("E2E_CHROME", "/usr/bin/google-chrome")
WAIT_MS = 60000  # a safety net for each state wait, never expected to expire
DIAG_CHARS = 6000   # and at most this much of each chrome:// page
FINGERPRINT_CHARS = 32   # openclaw_web_push.py's: the same fingerprints as its `gone` valve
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
                            ("openclaw_gateway", "OpenClaw", os.path.join(HERE, "fake_openclaw_pipe.py"))):
        form = {"id": fid, "name": name, "content": open(path).read(), "meta": {"description": name}}
        api(f"/api/v1/functions/id/{fid}/update" if fid in have else "/api/v1/functions/create", form, token)
        if not api(f"/api/v1/functions/id/{fid}", token=token)["is_active"]:
            api(f"/api/v1/functions/id/{fid}/toggle", {}, token)
    api("/api/v1/functions/id/web_push/valves/update",
        {"VAPID_PRIVATE_KEY_FILE": "/mnt/keys/vapid_private.pem", "VAPID_SUBJECT": "mailto:e2e@example.com"}, token)
    return token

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


def fingerprint(endpoint):
    """A push endpoint, short and comparable, without the token itself in the output."""
    return hashlib.sha256(endpoint.encode()).hexdigest()[:FINGERPRINT_CHARS] if endpoint else "none"


def token_of(page):
    """The token (its name here) of the user this page is signed in as."""
    email = page.evaluate("() => fetch('/api/v1/auths/').then((r) => r.json()).then((u) => u.email)")
    return next(t for t, user in SIGNED_IN.items() if user["cred"]["email"] == email)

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


def allow_notifications(ctx):
    """What the user's Allow in the prompt does: notifications and push for this origin."""
    ctx.grant_permissions(["notifications"], origin=BASE)
    # The permission lasts as long as this session (detached, it is "default" again), so it stays
    # attached, on a tab of its own: one on the page undoes ctx.set_offline on its next load.
    ctx.new_cdp_session(ctx.new_page()).send("Browser.setPermission", {
        "permission": {"name": "push", "userVisibleOnly": True}, "setting": "granted", "origin": BASE})

ENDPOINT = "async () => (await (await navigator.serviceWorker.getRegistration('/'))?.pushManager.getSubscription())?.endpoint"


def owui_log(since):
    return subprocess.run(["docker", "logs", "--since", str(int(since) - 1), os.environ.get("E2E_NAME", "owui-webpush-e2e")],
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True).stdout

# The page's fetch answers, kept to tell which bodies it never read (the worker counts as busy until
# a body it gave is read). The last UNREAD_KEPT only.
UNREAD_KEPT = 200
PAGE_READS = """((max) => { const kept = []; const f = window.fetch;
    window.fetch = function (...a) { const p = f.apply(this, a);
        p.then((r) => { kept.push({at: Date.now(), r}); if (kept.length > max) kept.shift(); }, () => {});
        return p; };
    window.ocE2eUnread = () => kept.filter((k) => !k.r.bodyUsed).map((k) => k.at + ' ' + k.r.status + ' ' + k.r.url);
})(%d)""" % UNREAD_KEPT


def lines(text):
    """A message's lines, blank ones left out: Open WebUI writes a blank line of its box as "  "."""
    return "\n".join(x.strip() for x in str(text).splitlines() if x.strip())

NOTHING_SENT_S = 6   # several of the app's reads are answered in it, each a chance to send


def plain_account():
    """A new account that is no admin: (its token, its id)."""
    cred = {"name": "E2E G", "email": f"g-{uuid.uuid4().hex[:8]}@e2e.example.com", "password": "e2e-pass-g"}
    token = api("/api/v1/auths/signup", cred)["token"]
    api("/api/v1/users/user/settings/update", {"ui": {"showChangelog": False}}, token)
    return token, api("/api/v1/auths/", token=token)["id"]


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


@pytest.mark.parametrize("recorded", [True, False], ids=["answers_recorded", "as_safari"])
def test_notifications_go_off_when_the_session_has_ended(owui, pw, recorded):
    """The session is over without a sign-out in the app (ended on the server, or its cookies gone): the app opens on the
    sign-in page, and this device's push address goes. Also where the browser's record has no status of an answer."""
    ctx, page, endpoint = notified_device(pw, owui)
    try:
        if not recorded:
            ctx.add_init_script("delete PerformanceResourceTiming.prototype.responseStatus")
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


@pytest.mark.parametrize("dismissed", [False, True], ids=["never_dismissed", "dismissed_once"])
def test_a_device_nobody_can_say_was_wanted_is_offered_and_not_turned_on(owui, pw, dismissed):
    """ELI-713, a device as the version before leaves it: allowed in the browser, no address, a sign-out mark that may have
    been a false one. Nothing is turned on by itself; "Enable notifications" shows, also where its first offer was once
    dismissed, and a tap turns them on."""
    ctx, page, _ = notified_device(pw, owui)
    try:
        page.evaluate("""async () => { await (await (await navigator.serviceWorker.getRegistration('/')).pushManager.getSubscription()).unsubscribe();
            localStorage.removeItem('ocPushWanted'); localStorage.setItem('ocPushUser', '');
            await (await caches.open('oc-push-signed-out')).put('/logout/before', new Response('')); }""")
        if dismissed:
            page.evaluate("() => localStorage.setItem('ocPushOffer', 'dismissed')")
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


BELL_SAYS = """() => { const b = document.getElementById('oc-push-bell');
    return b && { off: b.dataset.off, text: b.innerText.trim(), title: b.title, crossed: b.querySelectorAll('svg path').length > 1 }; }"""


def shot(page, name):
    """A still for the PR (E2E_SHOTS=<dir>)."""
    if os.environ.get("E2E_SHOTS"):
        page.screenshot(path=os.path.join(os.environ["E2E_SHOTS"], name + ".png"))


def test_a_lost_device_is_offered_again_and_its_bell_says_off(owui, pw):
    """ELI-713: the pill closed with × before, then the address is lost: offered again. Closed on that loss it stays closed, and
    the bell says Off, which is not what a muted chat's says. Blocked by the browser: said without a tap, and by the bell."""
    token = plain_account()[0]
    chat = api("/api/v1/chats/new", {"chat": {"title": "Chat Lost Device", "models": ["stub"], "messages": [],
                                              "history": {"messages": {}, "currentId": None}}}, token)["id"]
    ctx, page, endpoint = notified_device(pw, token)
    bar = page.locator("#oc-push-offer")

    def opened():
        page.goto(f"{BASE}/c/{chat}")
        page.locator("#oc-push-bell").wait_for(timeout=WAIT_MS)
        page.wait_for_function("() => window.ocPushState !== undefined", timeout=WAIT_MS)
        page.wait_for_timeout(NOTHING_SENT_S * 1000)
        return page.evaluate(BELL_SAYS)

    try:
        assert opened() == {"off": "", "text": "", "title": "Notifications on", "crossed": False}
        shot(page, "bell-on")
        page.evaluate("() => window.ocPushMute(0)")
        page.wait_for_function("() => document.getElementById('oc-push-bell').title === 'Muted'", timeout=WAIT_MS)
        muted = page.evaluate(BELL_SAYS)
        assert muted == {"off": "", "text": "", "title": "Muted", "crossed": True}
        shot(page, "bell-muted")
        page.evaluate("() => window.ocPushMute(null)")
        page.wait_for_function("() => document.getElementById('oc-push-bell').title === 'Notifications on'", timeout=WAIT_MS)

        put_state(token, {"gone": json.dumps([fingerprint(endpoint)]), "subscriptions": "[]"})
        page.evaluate("""() => { localStorage.setItem('ocPushOffer', 'dismissed'); localStorage.setItem('ocPushOfferAgain', 'dismissed');
            localStorage.removeItem('ocPushWanted'); }""")
        off = {"off": "off", "text": "Off", "title": "Notifications are off on this device", "crossed": False}
        assert opened() == off and bar.is_visible()
        shot(page, "lost-offered-again")
        bar.get_by_role("button", name="Dismiss").click()
        assert opened() == off and not bar.is_visible()
        shot(page, "bell-off")

        ctx.new_cdp_session(ctx.new_page()).send("Browser.setPermission", {"permission": {"name": "notifications"}, "setting": "denied", "origin": BASE})
        page.bring_to_front()
        blocked = {**off, "off": "blocked", "title": "Notifications are blocked on this device"}
        assert opened() == blocked and "browser settings" in bar.inner_text()
        shot(page, "blocked")
        bar.get_by_role("button", name="Dismiss").click()
        assert opened() == blocked and not bar.is_visible()
        page.locator("#oc-push-bell").click()
        bar.wait_for(timeout=WAIT_MS)

        ctx.new_cdp_session(ctx.new_page()).send("Browser.setPermission", {"permission": {"name": "notifications"}, "setting": "granted", "origin": BASE})
        page.bring_to_front()
        assert opened() == off
        page.locator("#oc-push-bell").click()
        page.wait_for_function("() => document.getElementById('oc-push-bell').dataset.off === ''", timeout=WAIT_MS)
        assert device_on(page)
    finally:
        ctx.close()


def test_a_lost_device_that_cannot_be_made_again_is_offered(owui, pw):
    """ELI-713: the address is lost, the page makes a new one by itself, and the browser refuses: offered. Closed, it stays
    closed on the next load, the bell says Off, and once the browser can again the device comes back by itself."""
    token = plain_account()[0]
    chat = api("/api/v1/chats/new", {"chat": {"title": "Chat Refused", "models": ["stub"], "messages": [],
                                              "history": {"messages": {}, "currentId": None}}}, token)["id"]
    ctx, page, endpoint = notified_device(pw, token)
    bar = page.locator("#oc-push-offer")
    ctx.add_init_script("""if (window.PushManager && localStorage.getItem('ocE2eRefuse'))
        PushManager.prototype.subscribe = () => Promise.reject(new DOMException('push service error', 'AbortError'));""")

    def opened():
        page.goto(f"{BASE}/c/{chat}")
        state_now = ready(page)
        page.locator("#oc-push-bell").wait_for(timeout=WAIT_MS)
        return state_now, page.evaluate(BELL_SAYS)["off"]

    try:
        put_state(token, {"gone": json.dumps([fingerprint(endpoint)]), "subscriptions": "[]"})
        page.evaluate("() => localStorage.setItem('ocE2eRefuse', '1')")
        state_now, off = opened()
        assert state_now.startswith("error:") and off == "off"
        bar.wait_for(timeout=WAIT_MS)
        shot(page, "refused-offered")
        bar.get_by_role("button", name="Dismiss").click()
        state_now, off = opened()
        page.wait_for_timeout(NOTHING_SENT_S * 1000)
        assert state_now.startswith("error:") and off == "off" and not bar.is_visible()
        page.evaluate("() => localStorage.removeItem('ocE2eRefuse')")
        assert opened()[0] == "saved" and device_on(page)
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


# --- This script arrives while Open WebUI waits for its renewal: Open WebUI has remembered the browser's fetch by then, and
# puts its own over this script's once the renewal is answered. The renewal itself this script's fetch never sees; it is
# back on top for the requests after it (oc-push.js, the first part).

OWN_CHECK = "/api/v1/auths/"
# This script's own check of the login at load gets its answer only after Open WebUI's renewal has been answered.
CHECK_AFTER_RENEWAL = """(() => { const f = window.fetch; let go; const renewed = new Promise((ok) => { go = ok; });
    window.fetch = function (input, init) {
        const url = new URL(input instanceof Request ? input.url : String(input), location.href).pathname;
        if (url.endsWith('/sessions/refresh/browser')) return f.call(this, input, init).finally(() => setTimeout(go, 500));
        if (url === '/api/v1/auths/' && new Headers(init?.headers).has('x-oc-own')) return renewed.then(() => f.call(this, input, init));
        return f.call(this, input, init); }; })()"""


def load_past_this_script(ctx, page, answer=None):
    past_this_script.load(ctx, page, BASE + "/", answer)


def session_over(ctx, page):
    past_this_script.leave(page)
    ctx.clear_cookies()


def login_to_renew(ctx, page):
    past_this_script.leave(page)
    ctx.clear_cookies(name="token")


def form(page, cred, password=None):
    page.locator("#email").fill(cred["email"])
    page.locator("#password").fill(password or cred["password"])
    before_sign_in(cred["email"], lambda s: page.wait_for_timeout(s * 1000))
    page.locator("button[type=submit]").first.click()


def sign_out(page):
    page.set_viewport_size({"width": 1280, "height": 844})   # the menu's button is on the rail beside the app there
    page.get_by_role("button", name="User menu").click()
    page.get_by_role("menuitem", name="Sign Out").click()
    page.wait_for_url("**/auth?state=logout*", timeout=WAIT_MS)
    page.locator("#email").wait_for(timeout=WAIT_MS)


def gone(page):
    end = time.time() + WAIT_MS / 1000
    while page.evaluate(ENDPOINT):
        assert time.time() < end, "still subscribed"
        page.wait_for_timeout(200)


def stays(page, endpoint):
    page.wait_for_timeout(NOTHING_SENT_S * 1000)
    assert page.evaluate(ENDPOINT) == endpoint


def same_page(page):
    return page.evaluate("() => window.ocE2eSamePage") is True


@pytest.mark.parametrize("last", [False, True], ids=["own_check_first", "own_check_last"])
def test_past_this_script_the_session_ended_before_the_open(owui, pw, last):
    """The address goes on the sign-in page, without another load."""
    ctx, page, _ = notified_device(pw, owui)
    try:
        if last:
            ctx.add_init_script(CHECK_AFTER_RENEWAL)
        session_over(ctx, page)
        load_past_this_script(ctx, page)
        page.locator("#email").wait_for(timeout=WAIT_MS)
        gone(page)
        assert same_page(page)
    finally:
        ctx.close()


def test_past_this_script_another_account_signs_in_on_the_form(owui, pw):
    """The renewal got no answer, so the address is still there. Another account signs in: it goes without another load, and
    nothing is turned on for the new account."""
    ctx, page, endpoint = notified_device(pw, owui)
    try:
        token, _ = plain_account()
        session_over(ctx, page)
        load_past_this_script(ctx, page, lambda r: r.abort())
        page.locator("#email").wait_for(timeout=WAIT_MS)
        stays(page, endpoint)
        form(page, SIGNED_IN[token]["cred"])
        page.locator("#chat-input").wait_for(timeout=WAIT_MS)
        gone(page)
        stays(page, None)
        assert same_page(page)
        assert json.loads(state(token).get("subscriptions") or "[]") == []
    finally:
        ctx.close()


def test_past_this_script_the_same_person_signs_in_on_the_form(owui, pw):
    """A wrong password first: nothing changes, and no loop of checks. Then signed in: still on, without a tap."""
    ctx, page, endpoint = notified_device(pw, owui)
    checks = []
    ctx.on("request", lambda r: checks.append(r.url) if r.url.endswith(OWN_CHECK) and r.headers.get("x-oc-own") else None)
    try:
        mine = SIGNED_IN[owui]["cred"]
        session_over(ctx, page)
        load_past_this_script(ctx, page, lambda r: r.abort())
        page.locator("#email").wait_for(timeout=WAIT_MS)
        stays(page, endpoint)
        checks.clear()
        form(page, mine, "not-the-password")
        stays(page, endpoint)
        assert not checks and page.locator("#email").is_visible(), checks
        form(page, mine)
        page.locator("#chat-input").wait_for(timeout=WAIT_MS)
        page.wait_for_function("() => window.ocPushState === 'kept'", timeout=WAIT_MS)
        stays(page, endpoint)
        assert same_page(page) and device_on(page)
        assert not page.locator("#oc-push-offer").is_visible()
    finally:
        ctx.close()


def test_past_this_script_a_sign_out_by_the_menu(owui, pw):
    """The address goes. Signed in again: off, and offered."""
    ctx, page, _ = notified_device(pw, owui)
    try:
        login_to_renew(ctx, page)
        load_past_this_script(ctx, page)
        page.locator("#chat-input").wait_for(timeout=WAIT_MS)
        sign_out(page)
        gone(page)
        form(page, SIGNED_IN[owui]["cred"])
        page.locator("#oc-push-offer").wait_for(timeout=WAIT_MS)
        assert page.evaluate(ENDPOINT) is None
    finally:
        ctx.close()


def test_past_this_script_the_session_ends_while_the_app_is_open(owui, pw):
    """Open WebUI finds out on its next request."""
    ctx, page, _ = notified_device(pw, owui)
    try:
        login_to_renew(ctx, page)
        load_past_this_script(ctx, page)
        page.locator("#chat-input").wait_for(timeout=WAIT_MS)
        ctx.clear_cookies()
        page.evaluate("() => window.fetch('/api/v1/chats/?page=1').then((r) => r.status, () => 0)")
        page.locator("#email").wait_for(timeout=WAIT_MS)
        gone(page)
    finally:
        ctx.close()


def test_past_this_script_the_login_is_renewed(owui, pw):
    """Only the 15-minute cookie is gone. Looked after without another load, at the open and while it is open."""
    ctx, page, endpoint = notified_device(pw, owui)
    try:
        login_to_renew(ctx, page)
        load_past_this_script(ctx, page)
        page.locator("#chat-input").wait_for(timeout=WAIT_MS)
        page.wait_for_function("() => window.ocPushState === 'kept'", timeout=WAIT_MS)
        ctx.clear_cookies(name="token")
        assert page.evaluate("() => window.fetch('/api/v1/chats/?page=1').then((r) => r.status)") == 200
        stays(page, endpoint)
        assert same_page(page) and device_on(page)
    finally:
        ctx.close()


@pytest.mark.parametrize("to_renew", [False, True], ids=["login_valid", "login_to_renew"])
def test_the_signed_out_page_opened_with_a_session(owui, pw, to_renew):
    """Open WebUI sends people there to confirm who they are, too, and renews nothing there: no sign-out."""
    ctx, page, endpoint = notified_device(pw, owui)
    try:
        page.goto("about:blank")
        if to_renew:
            ctx.clear_cookies(name="token")
        page.goto(BASE + "/auth?state=logout&form=signin")
        page.locator("#email").wait_for(timeout=WAIT_MS)
        stays(page, endpoint)
        page.goto(BASE + "/")
        page.locator("#chat-input").wait_for(timeout=WAIT_MS)
        stays(page, endpoint)
        assert device_on(page)
    finally:
        ctx.close()


@pytest.mark.parametrize("answer", [lambda r: r.fulfill(status=429, json={"detail": "Too many requests"}), lambda r: r.abort()],
                         ids=["429", "no_answer"])
def test_past_this_script_the_renewal_says_nothing(owui, pw, answer):
    """The login has to be renewed, and the renewal is refused for now or gets no answer."""
    ctx, page, endpoint = notified_device(pw, owui)
    try:
        login_to_renew(ctx, page)
        load_past_this_script(ctx, page, answer)
        page.locator("#email").wait_for(timeout=WAIT_MS)
        stays(page, endpoint)
    finally:
        ctx.close()
