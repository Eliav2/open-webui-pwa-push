// oc-push.js: the Web Push page script for Open WebUI (README.md).
// Serve it as Open WebUI's /static/loader.js (every page loads that file), or
// append it to yours. Replace the two placeholders when you serve it:
//   __VAPID_PUBLIC_KEY__  the VAPID public key, base64url (not a secret)
//   __FUNCTION_ID__       the id of the Web Push event function in Open WebUI
// Left empty (or not replaced), push is off: the service worker only (offline
// open, kept chats), with no "Enable notifications", bell or mute items.
// It registers /oc-sw.js and keeps this device's push subscription in that
// function's state (the user's Open WebUI settings), through Open WebUI's own API with the user's token.
// In a chat it adds a bell (mute this chat for every device of the user) and
// puts a reply that could not be sent from a notification into the message box.
// --- This script's fetch stays in the way of the page's requests (ELI-713). Open WebUI 0.14.2+ puts its own fetch over
// window.fetch once its login is renewed, around the one it found when it started. When this script arrived in between, that is
// the browser's own: its assignment then took this script out for as long as the page stayed, and a waiting message was sent
// twice or stayed on the device after it was sent. So window.fetch is a property here. A new function is asked once for an
// address that never reaches the network. It arrives at this script's fetch: built on it, all is well. It does not: this
// script's layers go over the new one.
// No loop, whatever the other function does: each fetch given out here keeps, for good, the one it was put over. One that was
// built on this script's after all, and only did not hand that address on, passes the layers twice and ends at the browser's.
(() => {
  const PROBE = "data:,oc-", TEXT = "string", FUNCTION = "function";
  const layers = [], reached = new Set(), browsers = window.fetch;
  let probes = 0, now;
  const over = (base) => {
    const all = layers.reduce((inner, layer) => layer(inner), base);
    return function (input, init) {
      const url = typeof input === TEXT ? input : input?.url || String(input);
      if (!url.startsWith(PROBE)) return all.call(this, input, init);
      reached.add(url);
      return Promise.resolve(new Response(""));
    };
  };
  // layer: (inner) => a fetch that calls inner. All of them are put in while this script loads.
  window.ocFetchLayer = (layer) => {
    layers.push(layer);
    now = over(browsers);
  };
  async function set(next) {
    now = next;
    if (typeof next !== FUNCTION) return;
    const probe = PROBE + ++probes;
    let asked;
    try { asked = next.call(window, probe); } catch (_) {}
    if (!reached.has(probe)) await Promise.resolve(asked).catch(() => {});   // one that waits for something first
    if (reached.delete(probe) || now !== next) return;   // built on this script's; or replaced meanwhile, and asked for itself
    now = over(next);
  }
  now = over(browsers);
  Object.defineProperty(window, "fetch", { configurable: true, enumerable: true, get: () => now, set: (next) => { set(next); } });
})();

(() => {
  const VAPID = "__VAPID_PUBLIC_KEY__", FN = "__FUNCTION_ID__";
  if (!("serviceWorker" in navigator)) return;
  // A placeholder the proxy did not fill in still starts with its marker.
  const PLACEHOLDER = "__";
  const given = (v) => !!v && !v.startsWith(PLACEHOLDER);
  // Push: both given by the proxy, and a browser with Web Push. Without it, the
  // service worker alone (SW-only mode): no offer, no subscription, no mute.
  const PUSH = given(VAPID) && given(FN) && "PushManager" in window && "Notification" in window;
  const FAILED = "error:";   // and why
  const PUSH_OFF = "push-off";   // window.ocPushState then
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  const standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
  // iOS has Web Push only in a web app added to the Home Screen.
  if (ios && !standalone) return;

  const store = {
    get: (k) => { try { return localStorage.getItem(k); } catch (_) { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch (_) {} },
  };
  const keyBytes = (b64) => Uint8Array.from(atob(b64.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  const sameKey = (buf) => {
    if (!buf) return false;
    const a = new Uint8Array(buf), b = keyBytes(VAPID);
    return a.length === b.length && a.every((x, i) => x === b[i]);
  };
  // OWN_READ marks this script's own reads: a chat read for its folder is not one of
  // Open WebUI's (oc-sw.js kept chats; the kept-chat mark below). The kept copy does
  // for showing the bell; OWN_FRESH asks for the network's (before a mute).
  const OWN_READ = "x-oc-own", OWN_KEPT = "1", OWN_FRESH = "fresh";
  // 0.14.2+ uses an HttpOnly session cookie. Never synthesize a bearer
  // (including "Bearer null") or turn the cookie into a cache identity.
  let cookieUser = "", generation = 0;
  // Whose the texts on this device are (drafts, messages waiting for the network): the account Open WebUI last confirmed on
  // this page. Not cookieUser, which an odd answer empties: only a sign-out, another account or a refused login ends it.
  let textUser = "";
  let pageUser = "";   // the first account confirmed on this page: another one's login does not make this page's texts its own
  let asking = null, answered = false;   // askTexts() on its way; Open WebUI has had an answer with this login
  function confirmTexts(id) {
    pageUser ||= id;
    setTextUser(id === pageUser ? id : "");
  }
  const askTexts = () => asking ||= (async () => {
    const before = identity();
    try {
      const user = await session();
      if (current(before)) confirmTexts(user?.id || "");
    } catch (error) {
      if (error.status === UNAUTHORIZED && current(before)) setTextUser("");
    } finally {
      asking = null;
    }
  })();
  const switchedOff = () => caches.has("oc-switched-off").catch(() => false);   // oc-sw.js SWITCHED_OFF
  const PUSH_BLOCK = "oc-push-signed-out", LOGOUT_KEY = "ocPushLogout";
  // The account that turned notifications on here. While it is signed in and the browser still allows them, an address that
  // went missing is made again without a tap (ELI-713). Emptied by a sign-out, another account, and the person's own switch,
  // the browser's permission taken back.
  const WANTED = "ocPushWanted";
  // The list of shown notifications is read in turn with the worker's shows (oc-sw.js inTurn): Chrome loses one being shown
  // meanwhile. After TURN_WAIT_MS without it, or in a browser without locks, it goes on.
  const TURN_LOCK = "oc-push-shown", TURN_WAIT_MS = 3000;   // oc-sw.js
  async function inTurn(work) {
    let started = false;
    try {
      return await navigator.locks.request(TURN_LOCK, { signal: AbortSignal.timeout(TURN_WAIT_MS) }, () => {
        started = true;
        return work();
      });
    } catch (err) {
      if (started) throw err;
      return work();
    }
  }
  async function revokePush() {
    store.set(LOGOUT_KEY, crypto.randomUUID());
    store.set("ocPushUser", "");
    store.set(WANTED, "");
    const block = caches.open(PUSH_BLOCK).then(c => c.put("/logout/" + crypto.randomUUID(), new Response("")));
    const registration = navigator.serviceWorker.getRegistration("/");
    await Promise.allSettled([block,
      registration.then(async reg => (await reg?.pushManager?.getSubscription())?.unsubscribe()),
      registration.then(async reg => {
        await inTurn(async () => { for (const n of await reg?.getNotifications() || []) n.close(); });
      }),
    ]);
  }
  addEventListener("storage", (event) => {
    if (event.key !== LOGOUT_KEY) return;
    invalidate();
    setTextUser("");
  });
  const identity = () => ({ generation, logout: store.get(LOGOUT_KEY), user: cookieUser, token: store.get("token") });
  const current = (a) => a.generation === generation && a.logout === store.get(LOGOUT_KEY) && a.user === cookieUser && a.token === store.get("token");
  function invalidate() {
    generation++;
    cookieUser = "";
    mutes = loadingMutes = null;
    hasDevices = here = false;
    window.ocPushState = "no-token";
    document.getElementById("oc-push-bell")?.remove();
    document.getElementById("oc-push-mute-menu")?.remove();
    document.getElementById(OFFER)?.remove();   // made for the account before; the next check offers again
  }
  function check(a) {
    if (!current(a)) throw new Error("Account changed");
  }
  async function validate(a) {
    check(a);
    if (a.token) return;
    const user = await session().catch(() => null);
    check(a);
    if (!a.user || user?.id !== a.user) {
      invalidate();
      if (user?.id && user.id !== a.user) await revokePush();
      throw new Error("Reload to confirm the account");
    }
  }
  async function boundState(a, body) {
    check(a);
    if (!a.user) throw new Error("No session");
    const response = await fetch("/oc-push-state", {
      method: body ? "POST" : "GET", cache: "no-store", redirect: "error",
      headers: { "x-oc-account": a.user, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    const result = response.ok ? await response.json() : void await finished(response);
    check(a);
    if (result?.account !== a.user) {
      // A rejected binding can mean the cookie changed while the request ran.
      await validate(a);
      invalidate();
      throw new Error("Account check failed");
    }
    await validate(a);
    return result.state;
  }
  const signedIn = () => store.get("token") || cookieUser;
  const authHeaders = () => {
    const token = store.get("token");
    return token ? { Authorization: "Bearer " + token } : {};
  };
  const session = () => call("/api/v1/auths/", undefined, OWN_FRESH);
  // An answer nobody reads stays an open request of the page. With a few of them Chrome took the page for one that still loads,
  // and held back its first push subscription for a minute (ELI-713).
  const finished = (r) => r.text().catch(() => {});
  const jsonOrNull = async (r) => { if (r.ok) return r.json(); await finished(r); return null; };
  const call = (path, body, own = OWN_KEPT) => fetch(path, {
    method: body ? "POST" : "GET",
    credentials: store.get("token") ? "omit" : "same-origin",
    headers: { ...authHeaders(), "Content-Type": "application/json", [OWN_READ]: own },
    body: body ? JSON.stringify(body) : undefined,
  }).then(async (r) => {
    if (r.ok) return r.json();
    await finished(r);
    throw Object.assign(new Error(path + " " + r.status), {status:r.status});
  });
  // The function's state (devices, mutes) is in the user's Open WebUI settings under its own key, not in its
  // user valves (ELI-442). Open WebUI 0.13's settings update replaces only the top-level keys it is sent. What
  // 0.6.0 kept in the user valves is read under it, field by field, so it carries over on the first write. A failed
  // read of those fails the write too: they may hold the only copy of the devices (no record: null).
  const STATE_KEY_PREFIX = "web_push:", SETTINGS = "/api/v1/users/user/settings";
  // `own`: the worker answers a read marked OWN_KEPT with the network's copy while it comes in time (the kept one only when
  // it is slow or down), and OWN_FRESH (the read before a write) with the network's alone: a kept copy of the state read
  // before a write put an old state back over a mute written a moment before (Open WebUI 0.13.5).
  async function loadState(own = OWN_KEPT, a = identity()) {
    if (!a.token) return boundState(a);
    const [settings, legacy] = await Promise.all([call(SETTINGS, undefined, own), call("/api/v1/functions/id/" + FN + "/valves/user", undefined, own)]);
    check(a);
    return { ...(legacy || {}), ...(settings?.[STATE_KEY_PREFIX + FN] || {}) };
  }
  // Read the state right before the write and change some fields. Two devices writing at the same moment can
  // still lose one write; the next write of either heals it.
  async function updateState(change, a = identity()) {
    await validate(a);
    const now = await loadState(OWN_FRESH, a);
    check(a);
    const next = { ...now, ...change(now) };
    const body = { [STATE_KEY_PREFIX + FN]: next };
    await validate(a);
    check(a);
    if (a.token) await call(SETTINGS + "/update", body);
    else await boundState(a, body);
    check(a);
    return next;
  }
  const parse = (raw, empty) => { try { return JSON.parse(raw || empty) || JSON.parse(empty); } catch (_) { return JSON.parse(empty); } };

  // A push service can retire a subscription the browser still holds (no
  // pushsubscriptionchange): the function then remembers it in `gone` by this
  // fingerprint (openclaw_web_push.py fingerprint()), and save() answers GONE
  // instead of saving the dead one again.
  const GONE = "gone", FINGERPRINT_CHARS = 32, HEX = 16, HEX_DIGITS = 2;
  const fingerprint = async (endpoint) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint)))]
    .map((b) => b.toString(HEX).padStart(HEX_DIGITS, "0")).join("").slice(0, FINGERPRINT_CHARS);
  async function save(sub, a) {
    const s = sub.toJSON();
    const print = await fingerprint(s.endpoint);
    check(a);
    let result = "kept";
    let device = store.get("ocPushDevice");
    if (!device) { device = crypto.randomUUID(); store.set("ocPushDevice", device); }
    await updateState((now) => {
      if (parse(now.gone, "[]").includes(print)) { result = GONE; return {}; }
      let list = parse(now.subscriptions, "[]");
      if (list.some((x) => x.endpoint === s.endpoint)) return {};
      result = "saved";
      // This device's earlier subscription is replaced, not kept beside the new one.
      list = list.filter((x) => x.device !== device);
      list.push({ ...s, device, ua: navigator.userAgent.slice(0, 120), at: Date.now() });
      return { subscriptions: JSON.stringify(list) };
    }, a);
    check(a);
    return result;
  }

  const GRANTED = "granted", UNDECIDED = "default", SAVED = "saved", KEPT_DEVICE = "kept";
  const NEEDS_ENABLE = "needs-enable", DENIED = "denied";
  async function ensure(explicit = false) {
    const before = identity();
    const cookie = !before.token;
    if (cookie && !PUSH) {   // the texts need the account with push off too
      await askTexts();
      return "no-token";
    }
    if (cookie) {
      // Refused is not signed out: the login's 15 minutes may be over, and Open WebUI renews it (renewalAnswered).
      const user = await session().catch(async error => {
        check(before);
        if (error.status === UNAUTHORIZED) setTextUser("");
        return null;
      });
      if (!current(before)) return "no-token";
      if (!user?.id) { invalidate(); return "no-token"; }
      const previous = store.get("ocPushUser");
      // Cookie replacement need not go through signout. A notification can
      // still be visible after its subscription is gone. Revoke before taking
      // the new identity snapshot, not just when getSubscription returns one.
      if ((previous && previous !== user.id) || (cookieUser && user.id !== cookieUser)) {
        const cleanup = revokePush();   // advances the shared logout epoch synchronously
        const after = identity();
        await cleanup;
        check(after);
        if (explicit || cookieUser) {
          invalidate();
          throw new Error("Account changed; reload this page");
        }
        const confirmed = await session();
        check(after);
        if (confirmed?.id !== user.id) throw new Error("Account changed again");
      }
      if (explicit && user.id !== cookieUser) throw new Error("Account changed; reload this page");
      cookieUser = user.id;
      confirmTexts(user.id);
    }
    // Open WebUI unregisters every service worker when it updates; this
    // registers ours again on the next page load.
    const a = identity();
    const reg = await navigator.serviceWorker.register("/oc-sw.js", { scope: "/" });
    await navigator.serviceWorker.ready;
    if (!PUSH) return PUSH_OFF;
    if (!cookie && Notification.permission !== GRANTED) return NO_PERMISSION;
    check(a);
    const user = cookie ? a.user : (await session())?.id;
    if (!user) throw new Error("Sign in again");
    let sub = await reg.pushManager.getSubscription();
    // Another user signed in on this device, or the key changed: a new
    // subscription, so the old one stops receiving (its push service answers
    // 410 and the function drops it).
    if (sub && (store.get("ocPushUser") !== user || !sameKey(sub.options?.applicationServerKey))) {
      await validate(a);
      await sub.unsubscribe();
      sub = null;
    }
    check(a);
    if (Notification.permission !== GRANTED) {
      store.set(WANTED, "");
      return NO_PERMISSION;
    }
    const block = await caches.open(PUSH_BLOCK);
    const markers = await block.keys();
    // Permission alone isn't consent: only an account that turned them on here gets its device back.
    if (cookie && !explicit) {
      // A mark: signed out here, maybe seen by the service worker alone. Offline mode off: nothing registers by itself.
      if (store.get(WANTED) !== user || markers.length || await switchedOff()) {
        if (!sub || markers.length) offer();
        return NEEDS_ENABLE;
      }
      const list = parse((await loadState(OWN_FRESH, a)).subscriptions, "[]");
      check(a);
      if (sub && list.some((x) => x.endpoint === sub.endpoint)) {
        await onHere(sub.endpoint);
        return KEPT_DEVICE;
      }
    }
    if (!explicit && markers.length) return NEEDS_ENABLE;
    const subscribe = async () => {
      await validate(a);
      const fresh = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(VAPID) });
      try { await validate(a); check(a); }
      catch (error) { await fresh.unsubscribe(); throw error; }
      return fresh;
    };
    // This device's address is lost and is made again without a tap. That can fail, or take Chrome minutes: the bell says "Off"
    // meanwhile, and a failure is offered like any loss (offer(): once for it, and its × holds).
    const lost = !explicit && (cookie || !sub);
    if (lost) loadMutes().then(placeBell).catch(() => {});
    const register = async () => {
      sub ||= await subscribe();
      const first = await save(sub, a);
      if (first !== GONE) return first;
      // Retired by the push service: a new subscription in its place.
      await validate(a);
      await sub.unsubscribe();
      sub = await subscribe();
      return save(sub, a);
    };
    const result = await register().catch((error) => {
      if (lost && !here && current(a)) offer();   // here: a tap has turned it on meanwhile
      throw error;
    });
    check(a);
    if (explicit && result !== GONE) {
      await validate(a);
      check(a);
      await Promise.all(markers.map(k => block.delete(k)));
      check(a);
    }
    store.set("ocPushUser", user);
    store.set(WANTED, user);
    if (result === GONE) {   // the new one too: still lost
      if (lost && !here) offer();
      return result;
    }
    store.set(OFFER_KEY, "");
    store.set(BLOCKED_KEY, "");
    saves++;
    await onHere(sub.endpoint);
    return result;
  }

  // The login changes while the app is open, or after this script's check at load was refused. Two signs, and after each one
  // this script's own check decides (ELI-713); no answer to it changes nothing.
  // 1. Open WebUI's renewal was answered. A 200 can be "no session" too. Only a check refused after that ends this device's
  //    notifications: a check refused alone can be the login's 15 minutes over, as can one after Open WebUI's "logout"
  //    message or on its signed-out page, where it renews nothing. No answer, 428, 429, 5xx: nothing.
  // 2. Someone signed in: Open WebUI tells its other tabs, and this script.
  // Its sign-out needs neither: the service worker sees it (oc-sw.js signedOut).
  // The same person as before: nothing changes, not even for a moment, or a tap on the offer just then would be refused.
  async function lookAgain(mayBeOver) {
    while (running) await running;   // a check on its way would undo or outdate this one
    const before = identity();
    const [id, status] = await session().then((u) => [u?.id, OK], (e) => ["", e.status]);
    if (!current(before)) return;
    if (id) {
      while (running) await running;   // started meanwhile
      if (id === cookieUser) return;
      invalidate();
      return run();
    }
    if (!mayBeOver || status !== UNAUTHORIZED) return;
    setTextUser("");
    if (!store.get("ocPushUser")) return;
    invalidate();
    await revokePush();
  }
  const RENEWAL = "/api/v1/auths/sessions/refresh/browser", OK = 200;
  async function renewalAnswered(answer) {
    if (!store.get("token") && (answer === OK || answer === UNAUTHORIZED)) await lookAgain(true);
  }
  let signedOutHere = false;   // signed out in this page: nothing is asked again until a sign-in
  // From the browser's record of the answers: Open WebUI 0.14 puts its own fetch over this script's when the script arrives
  // during the renewal. A browser whose record has no status (Safari): from this script's fetch, below.
  const answersRecorded = "responseStatus" in (window.PerformanceResourceTiming?.prototype || {});
  if (answersRecorded) {   // push off too: the texts need the account
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) if (e.name === location.origin + RENEWAL) renewalAnswered(e.responseStatus).catch(() => {});
    }).observe({ type: "resource", buffered: true });
  }
  const SIGNED_IN = "login";
  if (PUSH && window.BroadcastChannel) {
    new BroadcastChannel("webui-session").onmessage = ({ data }) => { if (data === SIGNED_IN && !store.get("token")) lookAgain(false).catch(() => {}); };
  }

  // The permission prompt needs a click (iOS requires one).
  let enabling;
  async function enable() {
    const a = identity();
    const permission = Notification.permission === UNDECIDED ? await Notification.requestPermission() : Notification.permission;
    check(a);
    return permission === GRANTED ? ensure(true) : DENIED;
  }
  // Chrome can take a minute for a browser's first subscription: until the end the offer (or a line, from the bell) says so,
  // and another tap does nothing.
  const TURNING_ON = "Turning on…";
  function enableHere() {
    if (enabling) return enabling;
    if (Notification.permission === DENIED) return offer(true);
    const a = identity();
    const bar = document.getElementById(OFFER);
    if (bar) {
      const [button, dismiss] = bar.children;
      button.textContent = TURNING_ON;
      button.setAttribute("aria-label", TURNING_ON);
      button.disabled = true;
      dismiss.remove();
    } else notice(TURNING_ON, { stay: true });
    const done = () => {
      document.getElementById(OFFER)?.remove();
      if (!bar) document.getElementById(NOTICE)?.remove();
    };
    return enabling = enable().then(async (state) => {
      check(a);
      window.ocPushState = state;
      done();
      if (state === DENIED) { drawBell(); return offer(true); }
      if (state !== SAVED && state !== KEPT_DEVICE) return notice("Notifications not enabled. Reload and try again.");
      await loadMutes();   // what is known stays until then: without it the bell would go for that moment
      chatPage();
      drawBell();
    }).catch(() => { done(); notice("Could not enable notifications. Reload and try again."); })
      .finally(() => { enabling = null; });
  }

  // Black in both themes: the light edge is what shows it on a dark page.
  const pill = "position:fixed;top:60px;left:50%;transform:translateX(-50%);z-index:9999;display:flex;gap:4px;" +
    "font:14px system-ui,sans-serif;background:#111;color:#fff;border:1px solid #ffffff59;border-radius:999px;padding:4px;box-shadow:0 2px 8px #0004";

  const NOTICE_RADIUS_PX = 14, NOTICE_PAD_PX = 10, NOTICE_PAD_X_EXTRA_PX = 4;
  // A rounded box, not the pill: a long text wraps to several lines on a phone. Its own width
  // (max-content, capped): from left:50% the box would otherwise only get half the screen.
  const wide = `;border-radius:${NOTICE_RADIUS_PX}px;padding:${NOTICE_PAD_PX}px ${NOTICE_PAD_PX + NOTICE_PAD_X_EXTRA_PX}px;` +
    "box-sizing:border-box;width:max-content;max-width:min(90vw,420px)";

  // Not while offline: it would sit where the offline pill is (below); it comes back online.
  const OFFER = "oc-push-offer", NO_PERMISSION = "no-permission";   // ensure()'s state for it
  // Also with the permission given and no address (NEEDS_ENABLE): a device that lost it, or signed in again. Its × is for what it
  // was closed on, not for ever: "never on here", or the one address that was lost (ADDRESS_KEY, by its fingerprint; "unknown"
  // for one lost before that was kept). The next loss is of another address, and is offered again. "Blocked by the browser" has
  // its own ×, over once the browser allows them. What is closed here the bell still says (drawBell).
  const OFFER_KEY = "ocPushOffer", BLOCKED_KEY = "ocPushBlocked", DISMISSED = "dismissed";
  const ADDRESS_KEY = "ocPushAddress", UNKNOWN = "unknown";
  const closedOn = () => (store.get("ocPushDevice") ? store.get(ADDRESS_KEY) || UNKNOWN : DISMISSED);
  // This device's push address, as the server has it too.
  async function onHere(endpoint) {
    here = hasDevices = true;
    drawBell();
    store.set(ADDRESS_KEY, await fingerprint(endpoint));
  }
  // Is this device in the server's list? One whose notifications were on before WANTED was kept: on here and on the server, it is
  // wanted. Its address here but not on the server: lost or taken off, nobody can say, so it is offered.
  async function thisDevice(list) {
    const user = cookieUser;
    const sub = Notification.permission === GRANTED ? await (await navigator.serviceWorker.getRegistration("/"))?.pushManager?.getSubscription() : null;
    if (user !== cookieUser) return;
    here = !!sub && list.some((x) => x.endpoint === sub.endpoint);
    if (here) await onHere(sub.endpoint);
    if (!user || !sub || store.get(WANTED) === user) return;
    const markers = await (await caches.open(PUSH_BLOCK)).keys();
    if (user !== cookieUser || markers.length) return;
    if (here) store.set(WANTED, user);
    else offer();
  }
  // asked: by a tap on the bell, whatever was closed before.
  function offer(asked = false) {
    const blocked = Notification.permission === DENIED;
    const key = blocked ? BLOCKED_KEY : OFFER_KEY, reason = blocked ? DISMISSED : closedOn();
    if (!blocked) store.set(BLOCKED_KEY, "");
    if (!signedIn() || (!asked && (!navigator.onLine || store.get(key) === reason || document.getElementById(OFFER)))) return;
    document.getElementById(OFFER)?.remove();
    const bar = document.createElement("div");
    bar.id = OFFER;
    bar.setAttribute("role", "region");
    bar.setAttribute("aria-label", "Notifications");
    bar.style.cssText = pill + (blocked ? wide : "");
    const btn = (text, label) => {
      const b = document.createElement("button");
      b.textContent = text;
      b.setAttribute("aria-label", label);
      b.style.cssText = "background:none;border:0;color:inherit;font:inherit;padding:6px 10px;border-radius:999px;cursor:pointer;white-space:nowrap";
      bar.appendChild(b);
      return b;
    };
    if (blocked) {
      const text = document.createElement("span");
      text.dir = "auto";
      text.textContent = "Notifications are blocked. Allow them in this site's browser settings, then open the app again.";
      bar.appendChild(text);
    } else btn("Enable notifications", "Enable notifications for replies").onclick = enableHere;
    btn("×", "Dismiss").onclick = () => { store.set(key, reason); bar.remove(); };
    document.body.appendChild(bar);
  }

  // A short line at the top of the page (a reply that was not sent, a failed mute).
  // One that must be read (nothing can be sent) stays until it is tapped.
  const NOTICE = "oc-push-notice", NOTICE_MS = 8000;
  function notice(text, { stay = false } = {}) {
    document.getElementById(NOTICE)?.remove();
    const n = document.createElement("div");
    n.id = NOTICE;
    n.setAttribute("role", "status");
    n.dir = "auto";
    n.style.cssText = pill + wide + ";text-align:center";
    n.textContent = text;
    n.onclick = () => n.remove();
    document.body.appendChild(n);
    if (!stay) setTimeout(() => n.remove(), NOTICE_MS);
  }

  const chatIdNow = () => (location.pathname.match(/^\/c\/([^/]+)/) || [])[1] || "";
  // Open WebUI's channels (/channels/<id>): messages there push as `channel.message` (ELI-548).
  const channelIdNow = () => (location.pathname.match(/^\/channels\/([^/]+)/) || [])[1] || "";

  // With no network, while the service worker opens the app from what it kept
  // (offline open on: its app cache is there), a pill says so. The message box
  // stays open: a message sent then waits on this device (the outbox, below).
  // A chat on screen from the copy the worker kept of it (oc-sw.js, kept chats)
  // while the network is there gets an "Updating…" pill until Open WebUI has the
  // network's copy, and nothing is sent from it: a message sent on an old copy could
  // branch off an old point of the chat. A send waits (ocHoldSend); with the stock
  // chat view, which can't make one wait, the box is locked (inert).
  const OFFLINE_PILL = "oc-offline", UPDATING_PILL = "oc-updating", NOT_SAVED_PILL = "oc-not-saved";
  const KEPT_APP = "oc-shell-v1";   // oc-sw.js SHELL
  const LOCKED = "ocOfflineLocked";   // data-oc-offline-locked on the locked composer
  const LOCKED_OPACITY = "0.5";
  const composer = () => document.getElementById("chat-input")?.closest("form");
  function lockComposer(on) {
    for (const f of document.querySelectorAll("[data-oc-offline-locked]")) {
      if (on && f === composer()) continue;
      f.inert = false;
      f.style.opacity = "";
      delete f.dataset[LOCKED];
    }
    const f = on && composer();
    if (!f || f.dataset[LOCKED]) return;
    f.inert = true;
    f.style.opacity = LOCKED_OPACITY;
    f.dataset[LOCKED] = "1";
  }
  let offline = false;
  const OFFLINE_TEXT = "Offline: messages are sent when you're back online";
  const OFFLINE_NO_OUTBOX = "Offline: this browser can't keep messages, so a send now fails";
  let outboxDb;   // the outbox's database (below); null: this browser keeps nothing
  // A chat opened offline that the worker has no copy of: it answers Open WebUI's read
  // with an error marked NOT_SAVED_HEADER, and Open WebUI takes its "chat not found" path
  // (it goes to "/"). That navigation, right after the marked read, is put back on the
  // chat's address, and the chat is parked there: a pill says why it is empty, and the
  // page reloads into the chat when the network is back. Leaving the chat unparks it. Open WebUI
  // 0.13.5's tabs view then writes "/" back (Tabs.svelte reflects the main chat's address, still "/"
  // for SvelteKit, with replaceState): while parked, that is put back too. Only a pushState (the
  // person going elsewhere) leaves the chat.
  const NOT_SAVED_HEADER = "x-oc-not-saved";   // oc-sw.js
  const HOME = "/";
  let notSaved = "";   // the chat whose read was just answered so, its "not found" not yet seen
  let parked = "";
  // Why (the header's value): the worker could not check the account (a session cookie offline), or nothing is kept here.
  const NEEDS_CONNECTION = "verify";   // oc-sw.js
  let notSavedWhy = "", parkedWhy = "";
  const keptChats = new Set();   // chats whose kept copy Open WebUI has, not yet the network's
  // Chats whose copy in this page, on screen or in Open WebUI's memory, is not the server's. This outlasts the mark, which ends at
  // the hard stop and on leaving the chat; only the server's copy on screen ends it (ocChatCurrent). So with the stock chat view,
  // which does not say that, it counts only until the hard stop's reload is through.
  const oldCopies = new Set();
  const oldCopy = (id) => keptChats.has(id) || (oldCopies.has(id) && (swaps() || (reloadStarted && id === chatIdNow())));
  window.ocOldCopy = oldCopy;   // a tab beside does not start from it (oc-sw.js CHAT_VIEW)
  // The mark ends when Open WebUI reads the network's copy. Open WebUI 0.13.5 does not always ask again (a fast
  // switch between two chats cuts its refresh), which left the chat "Updating…" with the box locked for good
  // (ELI-561). So it also ends on leaving the chat, and at this hard stop: the network's copy is then loaded
  // by a reload, once, unless a read of the chat is still on its way (a slow network is waited for).
  const KEPT_STOP_MS = 8000;
  const keptStops = new Map();   // chat -> the timer of its hard stop
  function keptMark(id) {
    keptChats.add(id);
    oldCopies.add(id);
    clearTimeout(keptStops.get(id));
    keptStops.set(id, setTimeout(() => keptStop(id), KEPT_STOP_MS));
  }
  function keptClear(id) {
    keptChats.delete(id);
    refreshedKept.delete(id);
    picked.delete(id);
    clearTimeout(keptStops.get(id));
    keptStops.delete(id);
  }
  // Open WebUI's chat view as the worker serves it (oc-sw.js CHAT_VIEW, ELI-364) shows a kept copy as it shows one from its own
  // memory, and swaps the server's in. It then says ocChatFromKept, and calls these: is this chat (what a read gave it) a
  // kept copy; it asks the server again now (its next read is no open, and the chat on screen is not the server's yet; the first
  // after a switch to a chat it had in its own memory is a check: OPEN_CHECKS); the
  // server's copy is the one on screen. With the stock view the mark ends when the refresh is read, as below.
  const swaps = () => window.ocChatFromKept === true;
  const keptAnswers = new WeakSet();
  window.ocKeptChat = (chat) => !!chat && keptAnswers.has(chat);
  // Chats Open WebUI has shown beside the page's own (a tab in its panel): what it reads of one is a refresh, not an open.
  const beside = new Set();
  window.ocChatRefresh = (id) => {
    if (id !== chatIdNow()) beside.add(id);
    if (id === opening) {
      opening = "";
      checking = id;
    }
    if (id !== chatIdNow()) return;
    swapping = id;
    keptMark(id);
    readOnly();
  };
  // The server's copy of a chat in a tab beside, for a view that has one in its memory (oc-sw.js CHAT_VIEW): `read` is Open
  // WebUI's own read of it. None (null), and the memory's is shown: no network, a failed read, the kept copy again, or a server
  // silent for `silent` ms, the worker's own measure of a network that is gone. Each piece of the answer that arrives starts
  // that time again: a big chat on a slow line is waited for, an answer that stops in the middle is not.
  const heard = new Map();   // chat -> told of each piece of a read of it, headers included, while its copy is waited for
  window.ocServersCopy = async (id, read, silent) => {
    if (!navigator.onLine) return null;
    if (id !== chatIdNow()) beside.add(id);   // not an open: the kept copy does not answer it
    const copy = read().then((chat) => (chat && !keptAnswers.has(chat) ? chat : null), () => null);
    let timer, piece;
    const gone = new Promise((ok) => {
      piece = () => {
        clearTimeout(timer);
        timer = setTimeout(() => ok(null), silent);
      };
    });
    piece();
    heard.set(id, piece);
    const first = await Promise.race([gone, copy]);
    clearTimeout(timer);
    if (heard.get(id) === piece) heard.delete(id);   // left and opened again: the later wait's stays
    return first;
  };
  // How many messages Open WebUI draws when the chat's last one changes from `from` to `to` (oc-sw.js CHAT_MESSAGES): for the
  // swap, those that came in on top of its own count, so that none above the reader goes.
  let swapping = "";   // the chat whose swap has not been drawn yet
  window.ocShownCount = (messages, from, to, count) => {
    if (!swapping || swapping !== chatIdNow() || !from) return count;
    let more = 0;
    const seen = new Set();
    for (let id = to; id && id !== from; id = messages[id]?.parentId) {
      if (seen.has(id)) return count;
      seen.add(id);
      more++;
      if (!messages[id]?.parentId) return count;   // `from` is not above `to`: another branch or chat
    }
    swapping = "";
    return count === null ? null : count + more;
  };
  // `show`: the chat view's own, to the newest message below the one given, if the server's copy has it.
  window.ocChatCurrent = (id, show) => {
    const pick = picked.get(id);
    keptClear(id);
    oldCopies.delete(id);
    if (id !== chatIdNow()) beside.add(id);
    if (pick) show?.(pick);
    if (id === chatIdNow()) endHold(true);
    readOnly();
  };
  // The refresh of a kept chat must bring the server's copy. No answer, an error of the server, or the kept copy again are
  // none: Open WebUI would empty the chat and go home, or take the old copy for current. It waits, still marked, and
  // asks again when the network or Open WebUI's socket is back, or the page is looked at again; and at each hard stop: "online"
  // can come a moment before the network works, and the socket need not have been lost.
  let backAgain = [], backs = 0;
  const back = () => { backs++; for (const ok of backAgain.splice(0)) ok(); };
  const noAnswer = (res) => !res || res.status >= SERVER_ERRORS || res.headers.has(KEPT_HEADER) || res.headers.has(NOT_SAVED_HEADER);
  async function serversCopy(ask, signal) {
    for (;;) {
      const asked = backs;
      const res = await ask().catch(() => null);
      if (signal?.aborted) throw signal.reason;
      if (!noAnswer(res)) return res;
      res?.body?.cancel().catch(() => {});   // an answer nobody reads stays an open request
      if (backs !== asked) continue;   // back since this was asked: that sign does not come again
      if (navigator.onLine) endHold(false, NOT_SENT);   // no network: readOnly
      await new Promise((ok, stop) => {
        backAgain.push(ok);
        signal?.addEventListener("abort", () => stop(signal.reason), { once: true });
      });
    }
  }
  addEventListener("online", back);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === VISIBLE) back(); });
  // A message sent now would hang on the old copy's last message. It is held (ocHoldSend), and so is a click on a button in
  // the messages (save an edit, rate, merge, regenerate): done on the server's copy, or it is said that it was not. What still asks for a reply (a shortcut, the outbox) is refused before it leaves:
  // with TOO_EARLY, which says nothing against the message (tryLater), so one that waits goes on waiting.
  const MESSAGE_BUTTONS = "#messages-container button, [id^='note-messages-'] button";
  const NOT_DONE = "Not done: this chat is still updating. Try again in a moment.";
  const NOT_SAVED = "Not saved: this chat was still updating. Try again in a moment.";
  document.addEventListener("click", (e) => {
    const on = locked() && e.target?.closest?.(MESSAGE_BUTTONS);
    if (!on) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    // The stock chat view does not say when the server's copy is on screen; and a message that waits goes first.
    if (!swaps() || (holding && !holding.on)) return notice(NOT_DONE);
    endHold(false);   // the last click counts: Cancel after Save
    const chat = chatIdNow();
    // Once Open WebUI has drawn the server's copy: it draws in microtasks, a timer comes after them.
    untilCurrent(on).then((go) => go && setTimeout(() => {
      if (chat !== chatIdNow()) return;
      if (on.isConnected) on.click();
      else notice(NOT_DONE);
    }, 0));
  }, true);
  function sentOnKept(url, init) {
    if (!swaps() || offline || !keptChats.size || ![COMPLETIONS, BOUND_SEND].includes(url.pathname) || typeof init?.body !== TEXT) return false;
    return keptChats.has(parse(init.body, "{}")?.chat_id);
  }
  // Nor does the old copy go back to the server: Open WebUI saves the whole chat it has on screen (its history, model and files) on
  // a click in the Overview, an edit or a rating, and the server takes the texts in it for newer. A pick in the
  // Overview is refused without a word, as nothing was written; anything else is said (the message buttons are held before). The message it was on is kept (ocChatPicked) and shown again on the server's copy. What changes one thing
  // (title, tags, machine, a spoken message) goes; a model picked goes without the copy's list of files, sent along with it.
  // Returns undefined (goes as it is), "" (refused), or the body to send.
  const picked = new Map();   // chat -> the last message of the branch on screen at a refused save
  window.ocChatPicked = (id) => picked.has(id);
  function savedOnKept(url, method, init) {
    const id = method === POST && url.origin === location.origin && (url.pathname.match(CHAT_READ) || [])[1];
    if (!id || !oldCopy(id) || typeof init?.body !== TEXT) return undefined;
    const body = parse(init.body, "{}");
    if (body.chat?.messages) {
      const at = body.chat.history?.currentId;
      if (at) picked.set(id, at);
      if (!body.chat.models) notice(NOT_SAVED);   // Messages.svelte updateChat; the Overview's save has the models
      return "";
    }
    if (!body.chat?.files) return undefined;
    delete body.chat.files;
    if (Object.keys(body.chat).length) return JSON.stringify(body);
    notice(NOT_SAVED);
    return "";
  }
  Object.defineProperty(window, "ocPushKept", {   // for tests and tools, like ocPushState
    get: () => ({ kept: [...keptChats], reading: Object.fromEntries(reading), stops: [...keptStops.keys()], replies: [...replyWaiting.keys()], refreshed: [...refreshedKept] }),
  });
  // The reload into a chat's network copy (the hard stop, the resync): that load's
  // first read is not an open (FRESH_RELOAD), and a reply waiting from a notification goes along (?oc-reply).
  let reloadStarted = false;   // a reload on its way: a second one before the page unloads would find the mark taken (ELI-584)
  function reloadFresh(id) {
    if (reloadStarted) return true;
    try { sessionStorage.setItem(FRESH_RELOAD, id); } catch (_) { return false; }
    reloadStarted = true;
    setTimeout(() => { reloadStarted = false; readOnly(); }, UNLOAD_GRACE_MS);   // a reload that did not unload the page may go again
    const reply = replyWaiting.get(id);
    if (reply) location.replace(location.pathname + "?" + new URLSearchParams({ [REPLY_PARAM]: reply }) + location.hash);
    else location.reload();
    return true;
  }
  const UNLOAD_GRACE_MS = 2000;   // a reload that did not unload the page: the box opens again
  function keptStop(id) {
    keptStops.delete(id);
    if (!keptChats.has(id)) return;
    if (reading.get(id) > 0) {   // a read is on its way, its body included: that ends the mark
      if (navigator.onLine && document.visibilityState === VISIBLE) back();   // or it failed and waits (serversCopy)
      return keptMark(id);
    }
    // Reload for the network's copy only when it can be better than this one: at most once per open of the chat
    // (reloadedFor), and not when the read after a reload, or Open WebUI's refresh, was answered the kept copy
    // again (refreshedKept: the network did not answer, e.g. the server is down: a reload would loop).
    const better = id === chatIdNow() && navigator.onLine && reloadedFor !== id && !refreshedKept.has(id);
    if (swaps() && !better) return;   // still not the server's copy: still marked, until it is or the page leaves the chat
    keptClear(id);
    if (better && reloadFresh(id)) return;   // locked until the page unloads: a reply put in the box now would go with the page
    readOnly();
  }
  const updating = () => keptChats.has(chatIdNow());
  // Every way to send goes through Open WebUI's submitPrompt, and that asks here first (oc-sw.js CHAT_VIEW). null: it goes now.
  // Otherwise the box stays as it is, and the send goes when the server's copy is on screen (ocChatCurrent) and `content()`, the
  // box's text and files, is still what it was. A changed text or leaving the chat ends the hold; so does a check that failed or
  // stalls, and that is said. A slow one that keeps coming is waited for. Without a network the message goes to the outbox, as one sent offline does.
  // Stalled: nothing arrived for this long, before the answer's first byte or between two. More than the 4.2 s after which the
  // worker takes a silent network as gone (oc-sw.js LIE_FI_MS, twice the slowest answer measured on Slow 3G): never too early.
  const SEND_STALL_MS = 5000;
  const NOT_SENT = "Not sent: this chat is still updating. Send it again in a moment.";
  let holding = null;
  window.ocHoldSend = (chat, content) => {
    if (!locked() || chat !== chatIdNow()) return null;
    if (holding) {   // Enter twice, or Enter and the button: one message
      if (holding.on) notice(NOT_SENT);
      return Promise.resolve(false);
    }
    const was = content();
    return untilCurrent().then((go) => go && content() === was);
  };
  // `on`: the button in the messages whose click waits, not a message.
  const untilCurrent = (on) => new Promise((done) => {
    holding = { done, on };
    stillComing();
    showHeld();
  });
  const boxChanged = () => { if (!holding?.on) endHold(false); };
  function stillComing() {
    if (!holding) return;
    clearTimeout(holding.stop);
    holding.stop = setTimeout(() => endHold(false, NOT_SENT), SEND_STALL_MS);
  }
  // An answer that is waited for (the check's, a tab beside's copy), telling of each piece that arrives and of a break.
  function watched(res, id) {
    if (!res.body) return res;
    const from = res.body.getReader();
    const body = new ReadableStream({
      async pull(to) {
        try {
          const { done, value } = await from.read();
          heard.get(id)?.();
          if (id === chatIdNow()) stillComing();
          if (done) to.close();
          else to.enqueue(value);
        } catch (err) {
          if (id === chatIdNow()) endHold(false, NOT_SENT);
          to.error(err);
        }
      },
      cancel: (why) => from.cancel(why),
    });
    return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  }
  function endHold(go, why) {
    if (!holding) return;
    const { done, stop, on } = holding;
    holding = null;
    on?.removeAttribute("aria-busy");
    clearTimeout(stop);
    showHeld();
    if (why) notice(on ? NOT_DONE : why);
    done(go);
  }
  // Open WebUI's send button has no loading state: a ring in place of its arrow.
  let heldStyle = null;
  function showHeld() {
    const button = document.getElementById(SEND_BUTTON);
    if (!holding) return button?.removeAttribute("aria-busy");
    if (!heldStyle) {
      heldStyle = document.createElement("style");
      heldStyle.textContent = `#${SEND_BUTTON}[aria-busy] svg{animation:oc-held 1s linear infinite;border:2px solid;border-top-color:transparent;border-radius:50%}
#${SEND_BUTTON}[aria-busy] path{display:none}@keyframes oc-held{to{transform:rotate(1turn)}}
:is(${MESSAGE_BUTTONS})[aria-busy=true]{opacity:.5;cursor:progress}`;
      document.head.appendChild(heldStyle);
    }
    (holding.on || button)?.setAttribute("aria-busy", "true");
  }
  // Open WebUI draws a new message box on each chat, and its first render can
  // replace what is in the page: both again while locked.
  const relock = new MutationObserver(() => { lockComposer(!swaps()); showHeld(); showPills(); });
  async function offlinePill() {
    offline = !navigator.onLine && await caches.has(KEPT_APP).catch(() => false) && !navigator.onLine;
    if (!navigator.onLine) document.getElementById(OFFER)?.remove();
    else if (window.ocPushState === NO_PERMISSION) offer();
    readOnly();
  }
  const unlocked = [];   // waiting for the message box of the chat on screen to take text, or for the page to leave that chat
  const locked = () => !offline && (updating() || reloadStarted);
  const writable = (chat) => (locked() && chat === chatIdNow() ? new Promise((ok) => unlocked.push(ok)) : Promise.resolve());
  const letGo = () => { for (const ok of unlocked.splice(0)) ok(); };
  function readOnly() {
    const on = locked();
    lockComposer(on && !swaps());
    if (!on) {
      if (holding) {
        const box = messageBox(), text = offline && outboxDb && box && !holding.on ? boxText(box) : "";
        endHold(false, text ? "" : NOT_SENT);
        if (text) queueFromBox(box, text);
      }
      letGo();
    }
    if (on) relock.observe(document.documentElement, { childList: true, subtree: true });
    else relock.disconnect();
    showPills();
  }
  function showPills() {
    const notHere = !!parked && parked === chatIdNow();
    statusPill(NOT_SAVED_PILL, notHere, parkedWhy === NEEDS_CONNECTION
      ? "This chat needs a connection to open. It opens when you're back online."
      : "This chat isn't saved on this device. It opens when you're back online.");
    statusPill(OFFLINE_PILL, offline && !notHere, outboxDb === null ? OFFLINE_NO_OUTBOX : OFFLINE_TEXT);
    statusPill(UPDATING_PILL, !offline && updating(), "Updating…");
  }
  function statusPill(id, on, text) {
    const shown = document.getElementById(id);
    if (!on) return shown?.remove();
    if (shown || !document.body) return;
    const p = document.createElement("div");
    p.id = id;
    p.setAttribute("role", "status");
    p.style.cssText = pill + ";padding:6px 14px;pointer-events:none";
    p.textContent = text;
    document.body.appendChild(p);
  }
  addEventListener("online", offlinePill);
  addEventListener("online", () => { if (parked && parked === chatIdNow()) location.reload(); });
  addEventListener("offline", offlinePill);
  offlinePill();

  // Open WebUI reads a chat with GET /api/v1/chats/<id>. Its first read after the
  // page went to the chat is the open: marked OPEN_READ, the service worker may
  // answer it from the kept copy (oc-sw.js kept chats), with KEPT_HEADER. Its later
  // reads (its refresh once it joins the chat's room) get the network's. The chat
  // stays marked until such a read comes and Open WebUI has read its body: it
  // merges it into the chat on screen right then.
  const CHAT_READ = /^\/api\/v1\/chats\/([0-9a-f-]+)$/;
  const KEPT_HEADER = "x-oc-kept", OPEN_READ = "x-oc-open", OPEN_SWAPS = "kept", OPEN_CHECKS = "check";   // oc-sw.js
  const GET = "GET";
  let onChat = chatIdNow();    // the chat the page is on
  let opening = onChat;        // the chat the page went to, its open read not yet sent
  let checking = "";           // the chat shown from Open WebUI's own memory since that, its read not yet sent
  let askedEarly = "";            // a chat read before the page went to it: Open WebUI asks on a mouse press in the sidebar
  // Reloaded into a chat's fresh copy (below): its first read is not an open.
  const FRESH_RELOAD = "ocReloadedForFreshChat";
  let reloadedFor = "";   // the chat this page was reloaded into for its network copy, until the page leaves it
  try {
    if (sessionStorage.getItem(FRESH_RELOAD) === onChat) { opening = ""; reloadedFor = onChat; }
    sessionStorage.removeItem(FRESH_RELOAD);
  } catch (_) {}
  const reading = new Map();     // chat -> Open WebUI's reads of it on their way (until their body is read)
  // chat -> the server's currentId in this tab's last read of it (Open WebUI's own, or the resync's): ELI-619 tells a
  // branch picked here ('<' / '>', which Open WebUI 0.13.5 never saves) from one another device chose since.
  const seenLeaf = new Map();
  // chat -> its updated_at in the same read: the resync asks the chat list for it first and reads the chat only when it moved.
  const seenSaved = new Map();
  const BODY_READERS = ["json", "text", "blob", "arrayBuffer"];
  const BODY_WAIT_MS = 120000;
  const refreshedKept = new Set();   // chats whose refresh got the kept copy too (no network then)
  // A change of route within the same chat (a query changed) is no new open.
  function wentTo() {
    if (chatIdNow() === onChat) return;
    keptClear(onChat);   // the chat left shows nothing now: its mark must not wait for a read that is not coming
    endHold(false);
    letGo();   // nor what waited for its box: the next chat can be locked too (its own kept copy)
    const to = chatIdNow();
    onChat = to;
    beside.delete(to);
    // Open WebUI 0.13.5 in a folder's tabs view goes to another page and back to the chat on every load (the URL is "/" for a
    // moment, then /c/<id> again). That is not a new open of the chat this page was reloaded into (reloadedFor): its first read
    // is not an open either, or it would be answered from the kept copy again, and the 8 s stop would reload again, forever
    // (ELI-570). Only a different chat is a new open, and clears the guard.
    if (to && to === reloadedFor) opening = "";
    else {
      opening = to === askedEarly ? "" : to;
      if (to) reloadedFor = "";
    }
    askedEarly = checking = "";
    readOnly();
  }
  window.ocFetchLayer((pageFetch) => function (input, init) {
    const req = input instanceof Request ? input : null;
    const url = new URL(req ? req.url : String(input), location.href);
    const method = (init?.method || req?.method || GET).toUpperCase();
    const id = method === GET && url.origin === location.origin &&
      !url.search && (url.pathname.match(CHAT_READ) || [])[1];
    const headers = new Headers(init?.headers || req?.headers);
    const save = savedOnKept(url, method, init);
    if (save) init = { ...init, body: save };
    if (save === "" || sentOnKept(url, init)) {
      return Promise.resolve(new Response(JSON.stringify({ detail: "This chat is still updating. Send it again in a moment." }),
        { status: TOO_EARLY, headers: { "Content-Type": "application/json" } }));
    }
    if (!id || headers.has(OWN_READ)) return pageFetch.call(this, input, init);
    const elsewhere = id !== chatIdNow() && id !== reloadedFor;
    const early = elsewhere && id !== askedEarly && !beside.has(id);
    const open = id === opening || early;
    if (elsewhere) askedEarly = id;
    if (open) {
      if (!early) opening = "";
      headers.set(OPEN_READ, swaps() ? OPEN_SWAPS : "1");
      init = { ...init, headers };
    } else if (id === checking) {
      checking = "";
      headers.set(OPEN_READ, OPEN_CHECKS);
      init = { ...init, headers };
    }
    // A read is on its way until its body is read, not only its headers: a big chat's body can still be
    // downloading when they are in, and a reload then throws that download away. It also ends when the
    // request is aborted, when it fails, and (a body Open WebUI never reads) BODY_WAIT_MS after the headers.
    reading.set(id, (reading.get(id) || 0) + 1);
    let ended = false, cap = null;
    const done = () => {
      if (ended) return;
      ended = true;
      clearTimeout(cap);
      reading.set(id, reading.get(id) - 1);
    };
    const signal = init?.signal || req?.signal;
    signal?.addEventListener?.("abort", done, { once: true });
    const ask = () => pageFetch.call(this, input, init);
    const checks = !open && swaps() && keptChats.has(id);
    return (checks ? serversCopy(ask, signal) : ask()).then((answer) => {
      heard.get(id)?.();
      const res = checks || heard.has(id) ? watched(answer, id) : answer;
      if (res.headers.has(KEPT_HEADER)) done();   // the kept copy's body is local and at once
      else {
        cap = setTimeout(done, BODY_WAIT_MS);
        for (const m of BODY_READERS) {
          const read = res[m];
          res[m] = function () { return read.call(this).finally(done); };
        }
      }
      if (res.headers.has(NOT_SAVED_HEADER) && id === chatIdNow() && !navigator.onLine) {
        notSaved = id;
        notSavedWhy = res.headers.get(NOT_SAVED_HEADER);
      }
      if (res.headers.has(KEPT_HEADER)) {
        keptMark(id);
        if (!open) refreshedKept.add(id);
        readOnly();
      } else if (keptChats.has(id) && !swaps()) {
        refreshedKept.delete(id);
        const body = res.json;
        res.json = function () {
          return body.call(this).finally(() => { keptClear(id); readOnly(); });
        };
      }
      const json = res.json;
      res.json = function () {
        return json.call(this).then((v) => {
          if (v && res.headers.has(KEPT_HEADER)) keptAnswers.add(v);
          const leaf = v?.chat?.history?.currentId;
          if (leaf) seenLeaf.set(id, leaf);
          if (v?.updated_at !== undefined) seenSaved.set(id, v.updated_at);
          return v;
        });
      };
      return res;
    }, (err) => { done(); throw err; });
  });

  // Open WebUI's socket (socket.io, a WebSocket at /ws/socket.io): Open WebUI
  // refreshes the chat on screen when it joins the chat's room, and again on every
  // reconnect; its coming up again starts the resync (socketUp).
  const SOCKET_PATH = "/ws/socket.io";
  const PageSocket = window.WebSocket;
  if (PageSocket) {
    window.WebSocket = class extends PageSocket {
      constructor(url, ...rest) {
        super(url, ...rest);
        if (!String(url).includes(SOCKET_PATH)) return;
        // Up once the server speaks (socket.io's open packet), not on the bare connect.
        let up = false;
        this.addEventListener("message", () => { if (!up) socketUp(); up = true; });
        this.addEventListener("close", () => { if (up) socketLost = true; up = false; });
      }
    };
  }
  // --- In a chat: the mute bell, and a reply that came back from a notification.

  const VISIBLE = "visible";
  // The two mute lists in the function's state, {id: until} (0 always):
  // chats, and folders (a folder's mute covers the folders inside it).
  const CHATS = "mutes", FOLDERS = "folder_mutes";
  const HOUR_S = 3600;
  const MUTE_FOR = [["for 1 hour", HOUR_S], ["for 8 hours", 8 * HOUR_S], ["always", 0]];
  let mutes = null;
  // hasDevices: some device of this user gets pushes; here: this one does. saves: a list read before a save here is an old one.
  let hasDevices = false, here = false, saves = 0;
  // This chat's folder and the user's folders, read when the bell is placed.
  let chatFolder = { chat: "", folder: null }, folders = {};
  const muteDeadline = u => {
    if (typeof u !== "number") return null;
    return u === 0 || u * 1000 > Date.now() ? u : null;
  };
  const until = (list, id) => muteDeadline(mutes?.[list]?.[id]);
  // The muted folder holding this chat's folder (itself or one above it).
  function mutedFolder(id) {
    for (const seen = new Set(); id && !seen.has(id); id = folders[id]?.parent_id) {
      if (until(FOLDERS, id) !== null) return id;
      seen.add(id);
    }
    return null;
  }

  // Open WebUI navigates a few times while it starts (each runs chatPage): they
  // share the one read on its way instead of each asking the server.
  let loadingMutes = null, problemShown = "";
  function loadMutes() {
    if (loadingMutes) return loadingMutes;
    const a = identity(), before = saves;
    const pending = loadState().then(async (v) => {
      check(a);
      const list = parse(v.subscriptions, "[]");
      if (before === saves) await thisDevice(list).catch(() => {});   // before the bell is drawn (mutes): it says so
      check(a);
      hasDevices = here || list.length > 0;
      mutes = { [CHATS]: parse(v[CHATS], "{}"), [FOLDERS]: parse(v[FOLDERS], "{}") };
      // A folder mute covers the folders inside it: the tree, read here and not when an alert comes (nativeChatMuted).
      if (Object.values(mutes[FOLDERS]).some((u) => muteDeadline(u) !== null)) loadFolders().catch(() => {});
      // The function could not send this user's notifications (openclaw_web_push.py
      // push_problem, e.g. no usable VAPID subject): say why, once per page.
      if (v.push_problem && hasDevices && v.push_problem !== problemShown) notice(problemShown = v.push_problem, { stay: true });
    }).finally(() => { if (loadingMutes === pending) loadingMutes = null; });
    return loadingMutes = pending;
  }

  async function loadFolders() {
    folders = Object.fromEntries(((await call("/api/v1/folders/")) || []).map((f) => [f.id, f]));
  }

  // fresh: the chat's folder now (a mute goes to it), not as kept on this device.
  async function loadFolder(id, fresh = false) {
    const folder = (await call("/api/v1/chats/" + id, undefined, fresh ? OWN_FRESH : OWN_KEPT))?.folder_id || null;
    if (folder) await loadFolders();
    chatFolder = { chat: id, folder };
    lightFolders.set(id, folder);   // kept after the page goes to another chat: its alerts still know the folder (ELI-647)
  }

  // Is `chat` in `folder` now? Asked of the folder's chat list (10 a page, the latest first), not of the chat: a long chat
  // is megabytes (ELI-628). Not found within the first pages of a long list, the chat itself answers.
  const FOLDER_LIST_PAGE = 10, FOLDER_LIST_PAGES = 5;
  async function chatIsIn(chat, folder) {
    for (let page = 1; page <= FOLDER_LIST_PAGES; page++) {
      const list = await call("/api/v1/chats/folder/" + folder + "/list?page=" + page, undefined, OWN_FRESH).catch(() => null);
      if (!Array.isArray(list)) break;
      if (list.some((c) => c.id === chat)) return true;
      if (list.length < FOLDER_LIST_PAGE) break;
    }
    await loadFolder(chat, true).catch(() => {});
    return chatFolder.chat === chat && chatFolder.folder === folder;
  }

  // The folder of a chat this page has not read, found without reading it (the chat's ⋯ in the sidebar; a long chat is megabytes,
  // ELI-628): the folders' chat lists, 10 a page. A folder id; null: in none of the folders; undefined: not known (a list
  // too long to search, or an error). chat -> folder, kept apart from chatFolder, which is the open chat's.
  const lightFolders = new Map();
  async function folderOfChat(chat) {
    await loadFolders();
    const inFolder = async (folder) => {
      for (let page = 1; page <= FOLDER_LIST_PAGES; page++) {
        const list = await call("/api/v1/chats/folder/" + folder + "/list?page=" + page, undefined, OWN_FRESH).catch(() => null);
        if (!Array.isArray(list)) return undefined;
        if (list.some((c) => c.id === chat)) return folder;
        if (list.length < FOLDER_LIST_PAGE) return null;
      }
      return undefined;
    };
    const answers = await Promise.all(Object.keys(folders).map(inFolder));
    return answers.find((f) => f) ?? (answers.includes(undefined) ? undefined : null);
  }
  // The folder this page knows a chat to be in: the open chat's, or what the chat's ⋯ found; null when it knows of none.
  const folderKnown = (id) => (chatFolder.chat === id ? chatFolder.folder : lightFolders.get(id) ?? null);

  // Which folder a chat is in, as the stock UI's own requests say: a folder's chat list in the sidebar, the folder's page
  // (Open WebUI 0.14.3, a folder's name clicked: {chats: [...]}; both hold only the chats directly in the folder) and a
  // chat's move (the answer is the chat, with its folder_id). Kept in lightFolders, so an open-tab alert is checked
  // against a muted folder with no request of ours (ELI-647).
  const MOVE_METHOD = "POST";   // POST below is declared later in this script
  const FOLDER_LIST = /^\/api\/v1\/chats\/folder\/([^/]+)\/list$/, FOLDER_PAGE_CHATS = /^\/api\/v1\/folders\/([^/]+)\/shared\/chats$/, CHAT_MOVE = /^\/api\/v1\/chats\/([^/]+)\/folder$/;
  window.ocFetchLayer((sidebarFetch) => function (input, init) {
    const out = sidebarFetch.call(this, input, init);
    if (!PUSH) return out;
    const req = input instanceof Request ? input : null;
    const url = new URL(req ? req.url : String(input), location.href);
    const method = (init?.method || req?.method || GET).toUpperCase();
    if (url.origin !== location.origin) return out;
    const listed = method === GET && (url.pathname.match(FOLDER_LIST) || url.pathname.match(FOLDER_PAGE_CHATS) || [])[1];
    const moved = method === MOVE_METHOD && CHAT_MOVE.test(url.pathname);
    if (!listed && !moved) return out;
    const folder = listed && decodeURIComponent(listed);
    out.then((res) => res.ok && res.clone().json()).then((body) => {
      const chats = Array.isArray(body) ? body : body?.chats;
      if (listed && Array.isArray(chats)) for (const c of chats) { if (c?.id) lightFolders.set(c.id, folder); }
      else if (moved && body?.id) {
        lightFolders.set(body.id, body.folder_id || null);
        if (chatFolder.chat === body.id) chatFolder = { chat: body.id, folder: body.folder_id || null };
      }
    }).catch(() => {});
    return out;
  });

  // Is an open-tab alert for `chat` muted? Asked by the stock layout (oc-sw.js GUARDED_ALERT) with the event chat and its own
  // signed-in user; never inferred from the open tab, the notification text or the title. Decided from what this page holds,
  // with no request: a request on the alert path can hang and hold the alert back (ELI-647). The chat's own mute, then the
  // folder it is known to be in and the folders above it (mutedFolder: up the tree, each folder once). Not held (mutes not
  // read yet, the chat's folder not known): not muted, the stock alert shows. Mutes are read again when the tab comes back.
  function nativeChatMuted(chat, user) {
    const a = identity();
    if (!chat || !user || user !== a.user || a.token || mutes === null) return false;
    if (until(CHATS, chat) !== null) return true;
    const folder = folderKnown(chat);
    return !!folder && mutedFolder(folder) !== null;
  }
  if (PUSH) window.ocNativeChatMuted = nativeChatMuted;

  // seconds: 0 always, null unmute.
  async function setMute(list, id, seconds) {
    const a = identity();
    const next = await updateState((now) => {
      const m = parse(now[list], "{}");
      const nowS = Math.floor(Date.now() / 1000);
      for (const k of Object.keys(m)) if (m[k] !== 0 && m[k] <= nowS) delete m[k];   // expired
      if (seconds === null) delete m[id];
      else m[id] = seconds ? nowS + seconds : 0;
      return { [list]: JSON.stringify(m) };
    }, a);
    check(a);
    mutes = { ...mutes, [list]: parse(next[list], "{}") };
    drawBell();
    window.ocPushMuted = { list, id, seconds };   // for tests and tools
  }

  const BELL = '<path stroke-linecap="round" stroke-linejoin="round" d="M14.857 17.082a23.848 23.848 0 0 0 5.454-1.31A8.967 8.967 0 0 1 18 9.75V9A6 6 0 0 0 6 9v.75a8.967 8.967 0 0 1-2.312 6.022c1.733.64 3.56 1.085 5.455 1.31m5.714 0a24.255 24.255 0 0 1-5.714 0m5.714 0a3 3 0 1 1-5.714 0"/>';
  const SLASH = '<path stroke-linecap="round" d="M3.5 3.5l17 17"/>';
  // In the user's locale; the day too when it is not today (an 8 hour mute set in the evening).
  const CLOCK = { hour: "2-digit", minute: "2-digit" };
  const MS_PER_S = 1000;
  const fmt = (until) => {
    if (until === 0) return "Muted";
    const d = new Date(until * MS_PER_S);
    const today = d.toDateString() === new Date().toDateString();
    return "Muted until " + (today ? d.toLocaleTimeString([], CLOCK) : d.toLocaleString([], { weekday: "short", ...CLOCK }));
  };

  const folderName = (id) => folders[id]?.name || "this folder";
  // What the bell says: the chat's own mute first, else its folder's.
  function bellState(id) {
    const own = until(CHATS, id);
    if (own !== null) return { muted: own, label: fmt(own) };
    const f = mutedFolder(folderKnown(id));
    if (f) return { muted: until(FOLDERS, f), label: fmt(until(FOLDERS, f)) + " (folder " + folderName(f) + ")" };
    return { muted: null, label: "Notifications on" };
  }

  const OFF_STYLE = { width: "auto", padding: "0 6px", gap: "3px", color: "" };
  const BLOCKED_STYLE = { ...OFF_STYLE, color: "#d97706" };
  const ON_STYLE = { width: "", padding: "", gap: "", color: "" };
  const needsReconnect = () => cookieUser && store.get(LOGOUT_KEY) && store.get("ocPushUser") !== cookieUser;
  function drawBell() {
    const b = document.getElementById("oc-push-bell");
    if (!b) return;
    // Off on this device is not a muted chat (crossed out): the word beside the bell. In the other icons' color, as it may be
    // what the person wants; only blocked by the browser has a warning's.
    const off = !here || needsReconnect(), blocked = Notification.permission === DENIED;
    const why = blocked ? "blocked" : "off";
    const { muted, label } = off ? { muted: null, label: `Notifications are ${why} on this device` } : bellState(b.dataset.chat);
    b.setAttribute("aria-label", label + ": change");
    b.title = label;
    b.dataset.off = off ? why : "";
    b.dataset.muted = muted === null ? "" : String(muted);
    b.querySelector("svg").innerHTML = BELL + (muted === null ? "" : SLASH);
    b.querySelector("span").textContent = off ? "Off" : "";
    Object.assign(b.style, !off ? ON_STYLE : blocked ? BLOCKED_STYLE : OFF_STYLE);
  }

  // The mute menu, under `anchor` (a DOMRect): the chat's own mute and its
  // folder's (`chat`), or only a folder's (`folder`); `off`: with a way to turn this device on. It opens in the browser's
  // top layer (a popover), so no toast or dialog of Open WebUI can sit over it
  // and take a tap meant for it; elsewhere it gets the highest z-index.
  const GUTTER = 8;   // px kept free at the screen's edges, as Open WebUI's own menus do
  const GAP = 6;      // px between the anchor and the menu
  const KEYDOWN = "keydown", RTL = "rtl", TEXT = "string";
  const TOP_LAYER = "2147483647";
  const MENU_ID = "oc-push-mute-menu";
  let closedBy = null;   // what the press that last closed the menu landed on
  function muteMenu(anchor, { chat = null, folder = null, off = false } = {}) {
    document.getElementById(MENU_ID)?.remove();
    const m = document.createElement("div");
    m.id = MENU_ID;
    m.setAttribute("role", "menu");
    const dir = document.documentElement.dir || "ltr";
    m.dir = dir;
    const dark = document.documentElement.classList.contains("dark");
    m.style.cssText = "position:fixed;inset:auto;margin:0;border:0;z-index:" + TOP_LAYER + ";min-width:170px;" +
      "max-width:calc(100vw - " + GUTTER + "px - " + GUTTER + "px);padding:4px;border-radius:12px;" +
      `font:14px system-ui,sans-serif;background:${dark ? "#222" : "#fff"};color:${dark ? "#eee" : "#111"};` +
      "box-shadow:0 4px 16px #0003;max-height:calc(100vh - " + GUTTER + "px - " + GUTTER + "px);overflow-y:auto;";
    // A line of text; a folder's name is isolated (<bdi>), so a Hebrew name keeps
    // its own direction inside the sentence and the punctuation stays outside it.
    const line = (parts, el) => {
      for (const p of parts) {
        if (typeof p === TEXT) el.append(p);
        else { const b = document.createElement("bdi"); b.textContent = p.name; el.append(b); }
      }
      return el;
    };
    const head = (...parts) => {
      const h = line(parts, document.createElement("div"));
      h.style.cssText = "padding:6px 10px;opacity:.6;font-size:12px;overflow-wrap:anywhere";
      m.appendChild(h);
    };
    const item = (parts, act) => {
      const i = line(parts, document.createElement("button"));
      i.setAttribute("role", "menuitem");
      i.style.cssText = "display:block;width:100%;text-align:start;background:none;border:0;color:inherit;font:inherit;padding:8px 10px;border-radius:8px;cursor:pointer;overflow-wrap:anywhere";
      i.onclick = () => { close(); return act(); };
      m.appendChild(i);
    };
    const muteItem = (parts, list, target, seconds) => item(parts, async () => {
      // The folder the menu names is the one known when the chat opened: the chat may have been moved since.
      if (chat && folder && list === FOLDERS && !(await chatIsIn(chat, folder))) {
        drawBell();
        return notice("This chat is in another folder now: open the bell again.");
      }
      await setMute(list, target, seconds).catch(() => notice("Could not change notifications."));
    });
    const separator = () => {
      const sep = document.createElement("hr");
      sep.style.cssText = "margin:4px 0;border:0;border-top:1px solid currentColor;opacity:.15";
      m.appendChild(sep);
    };
    const name = (id) => ({ name: folderName(id) });
    if (off) {
      item(["Enable notifications on this device"], enableHere);
      separator();
    }
    if (chat) {
      const own = until(CHATS, chat);
      head(own === null ? "This chat: notifications on" : "This chat: " + fmt(own));
      for (const [text, s] of MUTE_FOR) muteItem(["Mute " + text], CHATS, chat, s);
      if (own !== null) muteItem(["Unmute"], CHATS, chat, null);
    }
    // The folder: mute it (and the folders inside it), or unmute the folder
    // that mutes it, which may be one above.
    if (folder) {
      const by = mutedFolder(folder);
      if (chat) separator();
      head("Folder ", name(folder), ": ", ...(by ? [fmt(until(FOLDERS, by)), ...(by === folder ? [] : [" (by ", name(by), ")"])] : ["notifications on"]));
      for (const [text, s] of MUTE_FOR) muteItem(["Mute folder " + text], FOLDERS, folder, s);
      if (by) muteItem(["Unmute folder ", name(by)], FOLDERS, by, null);
    }
    const away = (e) => {
      if (e.type === KEYDOWN) { if (e.key === "Escape") close(); }
      else if (!m.contains(e.target)) { closedBy = e.target; close(); }   // that press must not open it again
    };
    function close() {
      m.remove();
      removeEventListener("pointerdown", away, true);
      removeEventListener("keydown", away, true);
    }
    // Escape works from the first moment: the menu opens inside the click now, and a key pressed at once is handled
    // before a timer is (Chrome runs input first), so a key listener cannot wait for one. A press listener waits
    // until the press that opened the menu has finished.
    addEventListener("keydown", away, true);
    setTimeout(() => { if (m.isConnected) addEventListener("pointerdown", away, true); });   // not for a menu closed meanwhile
    document.body.appendChild(m);
    if (m.showPopover) { m.popover = "manual"; m.showPopover(); }
    // Below the anchor, toward the start of the line; inside the screen with a gutter,
    // and above the anchor when there is no room below.
    const w = m.offsetWidth, h = m.offsetHeight;
    const rtl = getComputedStyle(m).direction === RTL;
    const clamp = (v, max) => Math.max(GUTTER, Math.min(v, max - GUTTER));
    const left = clamp(rtl ? anchor.left : anchor.right - w, innerWidth - w);
    const below = anchor.bottom + GAP;
    const top = below + h <= innerHeight - GUTTER ? below : clamp(anchor.top - GAP - h, innerHeight - h);
    m.style.left = Math.round(left) + "px";
    m.style.top = Math.round(top) + "px";
    // The first choice gets the focus, after a native menu that opened this one has
    // given the focus back to its own trigger.
    requestAnimationFrame(() => setTimeout(() => m.isConnected && m.querySelector(MENU_ITEM)?.focus({ preventScroll: true })));
    return m;
  }

  // First in the header's right-hand controls (before the chat menu ⋯, which
  // Open WebUI shows only to users who may share), styled like its buttons.
  // Open WebUI 0.13.2 on a wide screen hides that header row and draws the
  // chat's ⋯ in the chat's tab instead: there the bell goes just before it.
  // Open WebUI redraws its header freely: an observer puts the bell back.
  const HEADER_BUTTON = "flex shrink-0 cursor-pointer items-center justify-center size-6 rounded-lg text-gray-500 transition " +
    "hover:bg-gray-50/40 hover:text-gray-700 dark:text-gray-400 dark:hover:bg-gray-800/40 dark:hover:text-gray-200";
  const BELL_SIZE = "1.125rem";   // Open WebUI's header icons (size-4.5)
  const shown = (e) => !!e && e.getClientRects().length > 0;
  // A chat tab of a folder's tabs view (Open WebUI 0.13.5): an embedded chat draws its menu button without
  // #chat-context-menu-button, so the bell anchors on the structure (ELI-571): the selected chat tab's chip, its one menu trigger
  // (button[aria-haspopup], whatever its translated label), and the chat of the tab, read from the view its tab controls
  // (the URL's chat is not it). Found in a real Chrome, 0.13.5; the e2e holds the contract.
  const EMBEDDED_TAB = '[data-panel-tab^="chat:"]';   // by the chip's attribute, not its classes (styling may change)
  const SELECTED_EMBEDDED_TAB = EMBEDDED_TAB + ' [role="tab"][aria-selected="true"]';
  function embeddedSpot() {
    for (const chip of document.querySelectorAll(EMBEDDED_TAB)) {
      const tab = chip.querySelector('[role="tab"][aria-selected="true"]');
      const menuButton = tab && [...chip.querySelectorAll("button[aria-haspopup]")].find(shown);
      if (!menuButton) continue;
      const chat = document.getElementById(tab.getAttribute("aria-controls") || "")?.querySelector("[data-chat-id]")?.dataset.chatId;
      if (!chat) continue;   // the tab's chat is not drawn yet: the next redraw places the bell
      return { box: chip, before: [...chip.children].find((c) => c.contains(menuButton)), menuButton, chat };
    }
    return null;
  }
  // Where the bell goes: `box`, before `before` (null: first in it); `chat`: the chat it is for, when it is not the URL's.
  function bellSpot() {
    const menuButton = [...document.querySelectorAll("#chat-context-menu-button")].find(shown);
    const box = menuButton?.closest("nav div.flex-none");
    if (box) return { box, before: null, menuButton };
    const tab = menuButton?.closest(".panel-tab");
    if (tab) return { box: tab, before: [...tab.children].find((c) => c.contains(menuButton)), menuButton };
    const embedded = embeddedSpot();
    if (embedded) return embedded;
    // In an embedded chat tab the URL's chat is not necessarily the tab's: with the chip's structure not found, no bell is better
    // than the bell of the wrong chat.
    if (document.querySelector(SELECTED_EMBEDDED_TAB)) return null;
    const header = document.querySelector("nav div.flex-none.items-center.self-center");
    return shown(header) ? { box: header, before: null, menuButton: null } : null;
  }
  function placeBell() {
    const spot = bellSpot();
    const id = spot?.chat || chatIdNow();
    const old = document.getElementById("oc-push-bell");
    if (!id || !spot || mutes === null) { old?.remove(); return; }
    const placed = spot.before ? old?.nextElementSibling === spot.before : spot.box.firstElementChild === old;
    if (old && old.dataset.chat === id && old.parentElement === spot.box && placed) return;
    old?.remove();
    const { box, menuButton } = spot;
    const size = menuButton?.querySelector("svg")?.getBoundingClientRect().width;
    const b = document.createElement("button");
    b.id = "oc-push-bell";
    b.type = "button";
    b.dataset.chat = id;
    b.className = menuButton?.className || HEADER_BUTTON;
    b.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="1.5" stroke="currentColor"></svg><span style="font:600 12px system-ui,sans-serif"></span>';
    b.firstChild.style.width = b.firstChild.style.height = size ? size + "px" : BELL_SIZE;
    // The menu opens at once, with the folder known from when the chat opened (loadFolder, a kept copy): reading the chat
    // again for its folder is the whole chat, megabytes for a long one (ELI-628). That the chat is still in that folder
    // is checked when a folder mute is chosen (chatIsIn).
    b.onclick = (e) => {
      e.stopPropagation();
      if (closedBy && b.contains(closedBy)) { closedBy = null; return; }   // that press closed it
      if (!hasDevices || needsReconnect()) return enableHere();
      const open = () => muteMenu(b.getBoundingClientRect(), { chat: id, folder: chatFolder.chat === id ? chatFolder.folder : null, off: !here });
      if (chatFolder.chat === id) open();
      else loadFolder(id).catch(() => {}).then(open);   // not read yet (the bell was pressed first)
    };
    box.insertBefore(b, spot.before || box.firstElementChild);
    drawBell();
  }

  let queued = false;
  new MutationObserver(() => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => { queued = false; placeBell(); });
  }).observe(document.documentElement, { childList: true, subtree: true });

  // A reply from a notification: "compose" focuses the message box, "unsent"
  // puts the text that could not be sent into it and says so.
  // Each reply that could not be sent goes in the box once, whatever the URL says:
  // a run claims its draft by the draft's id (its time, from an older worker)
  // before it waits for anything, and a second run (SvelteKit puts back the
  // ?oc-reply this script took off; another navigation) finds it claimed and
  // does nothing. A claim that did not end in the box is given back.
  const claimed = new Set();   // draft ids a run of this page holds or put in the box
  // Open WebUI 0.13.5 writes its own URL back after the reply is in the box, ?oc-reply included (SvelteKit's
  // replaceState, twice): a run that finds no draft for a chat whose unsent reply this page put is that reply again.
  const UNSENT = "unsent";   // oc-sw.js
  const putFor = new Set();   // chats whose unsent reply this page put in the box
  // A reply waiting for its chat's box (locked while the chat is its kept copy): a
  // reload into the chat's fresh copy (above) keeps its ?oc-reply.
  const replyWaiting = new Map();   // chat -> mode
  const REPLY_PARAM = "oc-reply";
  async function pendingReply() {
    const id = chatIdNow();
    const q = new URLSearchParams(location.search);
    const mode = q.get(REPLY_PARAM);
    if (!id || !mode) return;
    q.delete(REPLY_PARAM);
    history.replaceState(history.state, "", location.pathname + (q.size ? "?" + q : "") + location.hash);
    // From here until the reply is in the box, a reload for the chat's fresh copy (reloadFresh)
    // takes it along: it can come before Open WebUI has drawn the box. The run that set it clears it.
    const mine = !replyWaiting.has(id);
    if (mine) replyWaiting.set(id, mode);
    try {
      await putReply(id, mode);
    } finally {
      if (mine) replyWaiting.delete(id);
    }
  }
  // A side chat's notification opens its parent with ?oc-side=<side chat> (oc-sw.js does not touch it).
  // Open WebUI's panel shows the side chat as a tab of the parent's saved view. On a screen that shows
  // the panel the tab is there; on a phone the panel is a sheet that starts closed on every load, opened
  // by the navbar's Tabs button. Both are found by structure, which is Open WebUI's contract here
  // (ChatTabs.svelte, Navbar.svelte, 0.13): the Tabs button is the navbar's one button with aria-expanded
  // and no menu behind it (its label is translated), and a tab's element id is `chat-panel-<tab id>`.
  // Open WebUI 0.13.5 saves the side chat's tab as a chat tab naming its parent (parentChatId), and rewrites a
  // view saved with a "side" tab that way when it reads it (Tabs/tabs.ts normalizeChatTab): either is the side chat's.
  const SIDE_PARAM = "oc-side", SIDE_TAB = "side", CHAT_TAB = "chat";
  const sideTabOf = (t, side, parent) => t.chatId === side && (t.kind === SIDE_TAB || (t.kind === CHAT_TAB && t.parentChatId === parent));
  const TABS_BUTTON = "nav button[aria-expanded]:not([aria-haspopup])";
  const PANEL_WAIT_MS = 15000;
  const ARIA = Object.freeze({ no: "false", yes: "true" });   // an aria-* attribute's two values
  function appears(find) {
    return new Promise((ok) => {
      if (find()) return ok(find());
      const o = new MutationObserver(() => { if (find()) { o.disconnect(); ok(find()); } });
      o.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
      setTimeout(() => { o.disconnect(); ok(find()); }, PANEL_WAIT_MS);
    });
  }
  async function pendingSide() {
    const id = chatIdNow();
    const q = new URLSearchParams(location.search);
    const side = q.get(SIDE_PARAM);
    if (!id || !side) return;
    q.delete(SIDE_PARAM);
    history.replaceState(history.state, "", location.pathname + (q.size ? "?" + q : "") + location.hash);
    const view = await call("/api/v1/chats/" + id + "/view", undefined, OWN_FRESH).catch(() => null);
    const tab = ((view?.state?.panels?.tabs) || []).find((t) => sideTabOf(t, side, id));
    if (!tab) return;
    const el = () => document.getElementById("chat-panel-" + encodeURIComponent(tab.id));
    if (!shown(el())) {
      const button = await appears(() => document.querySelector(TABS_BUTTON));
      if (button?.getAttribute("aria-expanded") === ARIA.no) button.click();
    }
    const tabEl = await appears(() => (shown(el()) ? el() : null));
    if (tabEl && chatIdNow() === id && tabEl.getAttribute("aria-selected") !== ARIA.yes) tabEl.click();
    window.ocPushSide = { chat: id, side, opened: !!tabEl };   // for tests and tools
  }
  async function putReply(id, mode) {
    let text = "", drafts = null, draft = null;
    const key = "/oc-push/draft/" + id;
    try {
      drafts = await caches.open("oc-push-drafts");
      const r = await drafts.match(key);
      if (r) {
        const d = await r.json();
        draft = String(d.id ?? d.at);
        if (claimed.has(draft)) return;   // another run has this reply
        claimed.add(draft);
        text = d.text || "";
      } else if (mode === UNSENT && putFor.has(id)) return;
    } catch (_) {}
    const box = await new Promise((ok) => {
      const find = () => document.querySelector("#chat-input");
      if (find()) return ok(find());
      const o = new MutationObserver(() => { if (find()) { o.disconnect(); ok(find()); } });
      o.observe(document.documentElement, { childList: true, subtree: true });
      setTimeout(() => { o.disconnect(); ok(find()); }, 15000);
    });
    // A locked box (offline, or the chat still its kept copy) takes no text: wait.
    if (box) await writable(id);
    // Still this chat's box (the page may have gone to another chat meanwhile).
    const now = chatIdNow() === id ? document.querySelector("#chat-input") : null;
    let put = false;
    if (now && !now.closest("form")?.inert) {
      now.focus();
      if (text) {
        // The reply replaces what the box holds: Open WebUI 0.13.5 has put the chat's own draft back by now
        // (0.13.2 did it later), and the reply went in at the caret, before it, as one line with it.
        window.getSelection?.()?.selectAllChildren(now);
        document.execCommand("insertText", false, text);
        put = now.innerText.includes(text);
      }
    }
    // Dropped only once it is in the box: otherwise it stays on the device, not lost.
    if (put) {
      if (mode === UNSENT) putFor.add(id);
      await drafts?.delete(key).catch(() => {});
      notice("Your reply was not sent. It is in the message box.");
    } else if (draft !== null) claimed.delete(draft);
    window.ocPushReply = { mode, text, put };
  }

  // A chat on screen, however it was opened: its notifications on this device
  // are read, close them (the tag is oc-sw.js's, one per chat).
  const TAG_PREFIX = "chat-", CHANNEL_TAG_PREFIX = "channel-";
  // Whatever is on screen: the chat's and the channel's notifications are read.
  const seenHere = () => Promise.all([seen(chatIdNow()), seen(channelIdNow(), CHANNEL_TAG_PREFIX)]);
  async function seen(id, prefix = TAG_PREFIX) {
    if (!id || document.visibilityState !== VISIBLE) return;
    const reg = await navigator.serviceWorker.getRegistration("/");
    // Marked as this code's own close first (oc-sw.js OWN_CLOSES): not a swipe. Without
    // Cache Storage the mark is skipped, never the close.
    const own = await caches.open("oc-push-own-closes").catch(() => null);
    await inTurn(async () => {
      for (const n of (await reg?.getNotifications({ tag: prefix + id })) || []) {
        await own?.put("/oc-push/closed/" + n.tag + "/" + n.timestamp, new Response("")).catch(() => {});
        n.close();
      }
    });
    window.ocPushRead = id;   // for tests and tools, like ocPushState
  }

  async function chatPage() {
    seenHere().catch(() => {});
    if (!signedIn() || !PUSH) return;
    if (mutes === null) await loadMutes().catch(() => {});
    placeBell();
    pendingReply();
    pendingSide();
    const id = chatIdNow();
    if (id && chatFolder.chat !== id) loadFolder(id).then(drawBell).catch(() => {});
  }

  // One run at a time; each run is for the token it started with.
  let running = null, ranFor;
  const run = () => {
    const started = generation;
    return running ||= (ranFor = store.get("token"), ensure())
    .catch((e) => FAILED + e.message).then((state) => {
      running = null;
      // Refused at load, before Open WebUI had renewed the login (a phone that slept): it has had answers since.
      if (answered && !store.get("token") && !textUser && !signedOutHere) { answered = false; return run(); }
      if (started !== generation) return "no-token";
      // The token changed while this run was on its way: the result is stale.
      const t = store.get("token");
      if (t && t !== ranFor) return run();
      if (!here || !state.startsWith(FAILED)) window.ocPushState = state;   // a late failure says nothing about the tap that worked
      if (state === NO_PERMISSION) offer();
      chatPage();
      return state;
    });
  };

  // Open WebUI signs in, signs up and signs out without a page load: it stores
  // the token, then navigates on the client (SvelteKit calls history.pushState
  // or replaceState). Each navigation checks whether the token changed since the
  // last run, and runs again if so.
  const replaceState = history.replaceState;
  const REFLECTED = "replaceState";   // how Open WebUI writes an address it already shows
  function stayOnChat(how) {
    const id = notSaved || (how === REFLECTED ? parked : "");
    notSaved = "";
    if (id && location.pathname === HOME) {
      replaceState.call(history, history.state, "", "/c/" + id);
      if (id !== parked) parkedWhy = notSavedWhy;
      parked = id;
    } else if (parked !== chatIdNow()) parked = "";
  }
  let outboxAt = chatIdNow();
  const navigated = (how) => {
    stayOnChat(how);
    wentTo();
    readOnly();
    if (outboxAt !== chatIdNow()) again();   // a chat opened
    else outboxNow();
    outboxAt = chatIdNow();
    const t = store.get("token");
    if ((t && t !== ranFor) || (!t && !cookieUser && chatIdNow())) run();
    else chatPage();
  };
  for (const k of ["pushState", "replaceState"]) {
    const orig = history[k];
    history[k] = function (...args) {
      const r = orig.apply(this, args);
      navigated(k);
      return r;
    };
  }
  addEventListener("popstate", () => navigated());

  // An app left open in the background picks up a new service worker when it
  // comes back to the front (install, skipWaiting, claim), without a reload.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== VISIBLE) return;
    navigator.serviceWorker.getRegistration("/").then((r) => r && r.update()).catch(() => {});
    const id = chatIdNow();
    seenHere().catch(() => {});
    // Mutes may have changed on another device.
    if (PUSH && signedIn() && id) Promise.all([loadMutes(), loadFolder(id)]).then(drawBell).catch(() => {});
  });

  // --- A chat left on screen while the app was away (ELI-619) ------------------
  // Open WebUI 0.13.5 reads the chat on screen again on a socket reconnect only when none of its tasks runs and its
  // last reply is unfinished (Chat.svelte handleSocketConnect), and never when the page comes back to the front
  // (+layout.svelte handlePageVisible). Events sent while a phone's page was frozen or its socket down are lost: a
  // phone that was away while another device moved the chat on kept the old messages, and a finished reply's
  // spinner, until a manual reload. So, back in front after RESYNC_AWAY_MS (or restored from the back/forward
  // cache), and on every socket reconnect, the page reads the chat from the network and reloads into it
  // (reloadFresh) when the screen's last message is not the server's, or the server's is finished and the screen's
  // still runs. At most one such reload per RESYNC_AGAIN_MS (a reload that does not fix it never loops).
  const RESYNC_AWAY_MS = 3000, RESYNC_SETTLE_MS = 1500, RESYNC_AGAIN_MS = 30000, RESYNC_AT = "ocResyncAt";
  const MESSAGE_EL = /^message-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;
  const RUNNING_MARKS = ".animate-cursor-pulse, .shimmer, .animate-spin";   // Open WebUI's cursor, status shimmer, spinner
  let awayAt = 0, socketsEverUp = false;
  function socketUp() {
    back();
    if (socketsEverUp) resyncSoon();
    if (socketLost && held) again();   // lost and back since the send that failed: the network is back
    socketsEverUp = true;
  }
  function screenLeaf() {
    const els = [...document.querySelectorAll('[id^="message-"]')].filter((e) => MESSAGE_EL.test(e.id));
    const el = els[els.length - 1];
    return el ? { id: el.id.match(MESSAGE_EL)[1], running: !!el.querySelector(RUNNING_MARKS) } : null;
  }
  // Reload only when the server is AHEAD of the screen, never when the screen is ahead (W8 on #24): a message sent here
  // whose save has not landed (likeliest on the flaky network that makes reconnects) would be dropped by the reload.
  //   - the screen's last message is unknown to the server: a send not saved yet -> no (the next trigger reads again);
  //   - it is the server's last message: only if the server finished it and the screen still draws it running;
  //   - the server's last message is a descendant of it (the server has more): yes;
  //   - the server's last message is its ancestor (the screen's newer message is saved, the server's currentId not
  //     moved yet): no;
  //   - it is on another branch (another device regenerated or edited): yes, the server's branch is what was chosen last.
  //   On another branch, the branch on screen may also be one picked HERE: Open WebUI 0.13.5 never saves a '<' / '>'
  //   switch (Messages.svelte sets currentId locally), so the server's currentId is then just an older choice. It is
  //   another device's only when the server's currentId changed since this tab last read the chat (seenLeaf) or, with
  //   no read seen, when the server's last message is newer than this page.
  const ancestorOf = (msgs, older, from) => {
    for (let id = msgs[from]?.parentId, n = 0; id && n < MAX_DEPTH; id = msgs[id]?.parentId, n++) if (id === older) return true;
    return false;
  };
  function serverAhead(chat, msgs, leaf, last, s) {
    if (!msgs[s.id]) return false;
    if (s.id === leaf) return last.done !== false && s.running;
    if (ancestorOf(msgs, s.id, leaf)) return true;     // the server has more after the screen's last message
    if (ancestorOf(msgs, leaf, s.id)) return false;    // the screen is ahead (saved, currentId not moved yet)
    const seen = seenLeaf.get(chat);
    return seen !== undefined ? leaf !== seen : (Number(last.timestamp) || 0) * SECOND_MS > loadedAt;
  }
  const SECOND_MS = 1000;
  const loadedAt = Date.now();
  const MAX_DEPTH = 100000;   // a parent loop in a damaged history ends the walk
  // When the chat was last saved, from the chat list (60 a page, the latest first, pinned and in folders too), not from the chat:
  // a long chat is megabytes (ELI-628). undefined: not found in the first pages, or the list failed.
  const CHAT_LIST_PAGE = 60, CHAT_LIST_PAGES = 3;
  async function savedAt(chat) {
    for (let page = 1; page <= CHAT_LIST_PAGES; page++) {
      const list = await call("/api/v1/chats/?include_pinned=true&include_folders=true&page=" + page, undefined, OWN_FRESH).catch(() => null);
      if (!Array.isArray(list)) return undefined;
      const found = list.find((c) => c.id === chat);
      if (found) return found.updated_at;
      if (list.length < CHAT_LIST_PAGE) return undefined;
    }
    return undefined;
  }
  // Open WebUI's own refresh, if it makes one, goes first: the screen is compared after it.
  const resyncSoon = () => setTimeout(() => resync().catch(() => {}), RESYNC_SETTLE_MS);
  async function resync() {
    const id = chatIdNow();
    if (!id || !navigator.onLine || !store.get("token") || keptChats.has(id) || reading.get(id) > 0) return;
    // Saved since this tab last read it? A screen with no reply running, and a chat not saved since this tab's last read of it, is
    // not behind: nothing is read. Anything else reads the chat, as before.
    const on = screenLeaf();
    const was = seenSaved.get(id);
    if (on && !on.running && was !== undefined && (await savedAt(id)) === was) return;
    if (id !== chatIdNow() || reading.get(id) > 0) return;
    const read = await call("/api/v1/chats/" + id, undefined, OWN_FRESH).catch(() => null);
    const h = read?.chat?.history;
    if (!h || id !== chatIdNow() || reading.get(id) > 0) return;
    const msgs = h.messages || {}, leaf = h.currentId, last = msgs[leaf], s = screenLeaf();
    if (!leaf || !last || !s) return;
    const ahead = serverAhead(id, msgs, leaf, last, s);
    seenLeaf.set(id, leaf);
    if (read.updated_at !== undefined) seenSaved.set(id, read.updated_at);
    if (!ahead) return;
    let at = 0;
    try { at = Number(sessionStorage.getItem(RESYNC_AT)) || 0; } catch (_) { return; }
    if (Date.now() - at < RESYNC_AGAIN_MS) return;
    try { sessionStorage.setItem(RESYNC_AT, String(Date.now())); } catch (_) { return; }
    reloadFresh(id);
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== VISIBLE) { awayAt = Date.now(); return; }
    const away = awayAt ? Date.now() - awayAt : 0;
    awayAt = 0;
    if (away >= RESYNC_AWAY_MS) resyncSoon();
  });
  addEventListener("pageshow", (e) => { if (e.persisted) resyncSoon(); });

  // A tap on a notification while this page is open: the service worker asks
  // the page to open the chat (oc-sw.js "oc-open-chat"). It opens like a link in
  // the sidebar: SvelteKit handles a click on any same-origin link in the
  // document, so the page stays (no reload). Already on it: nothing to do.
  const OPEN_CHAT = "oc-open-chat", OPEN_CHAT_ACK = "oc-open-chat-ack";
  navigator.serviceWorker.addEventListener("message", (e) => {
    const m = e.data || {};
    if (m.type !== OPEN_CHAT) return;
    // To the worker that asked (it holds the request), not the page's controller:
    // a page can have none, or a newer one.
    e.source?.postMessage({ type: OPEN_CHAT_ACK, id: m.id });
    const to = new URL(m.url, location.origin);
    if (to.origin !== location.origin) return;
    if (to.pathname === location.pathname && !to.search) {
      window.ocPushOpenedSame = true;
      seenHere().catch(() => {});
      return;
    }
    const a = document.createElement("a");
    a.href = to.pathname + to.search;
    a.hidden = true;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.ocPushOpened = to.pathname.split("/")[2] || "";   // /c/<id> or /channels/<id>
  });
  navigator.serviceWorker.startMessages?.();

  // --- Items in Open WebUI's own ⋯ menus: a chat's (Mark as read, Mute
  // notifications) and a folder's (Mute folder), in the sidebar and on a folder's page.
  // The DOM contract with Open WebUI 0.13.0 (e2e/ tests it), found by structure
  // and icon, not by text (the menus are translated):
  // - a chat in the sidebar is a box whose child #sidebar-chat-item holds the
  //   chat's link, with its ⋯ (button[aria-haspopup]) further inside the box;
  // - a folder in the sidebar is #folder-<id>-button holding its ⋯; on the
  //   folder's page (/folders/<id>) the ⋯ is outside the sidebar. A real touch on
  //   a phone lands on the folder's link (a menu trigger too, aria-haspopup), not
  //   on the ⋯ button: the same menu opens, so any trigger in the row counts;
  // - the menu is a [role=menu] with .app-dropdown-menu holding
  //   button[role=menuitem] items; a chat's has "Mark as unread", a folder's
  //   "Mark all as read", each known by its icon path.
  // Our items are copies of that native item (same look), placed after it.
  // When a menu we expect does not match, nothing is added and the console says
  // so once: the native items are never changed.
  const MENU_BOX = ".app-dropdown-menu";
  const MENU_ITEM = "button[role=menuitem]";
  const UNREAD_ICON = "M8 12L11 15L16 10";
  const READ_ALL_ICON = "m4.5 12.75 6 6 9-13.5";
  const CHAT_LINK = ':scope > #sidebar-chat-item a[href^="/c/"]';
  const CHAT_PATH = "/c/";
  const FOLDER_ROW = /^folder-(.+)-button$/;
  const FOLDER_PAGE = /^\/folders\/([^/]+)/;
  // How far up from the ⋯ button its chat's box may be (Open WebUI 0.13: 5).
  const TRIGGER_DEPTH = 8;
  // A menu that opens later than this after the press is not that chat's.
  const MENU_AFTER_MS = 2000;
  const OURS = "ocPushItem";   // data-oc-push-item on what we add
  let pressed = null;
  const logged = new Set();

  // What the pressed ⋯ belongs to, by a pointer or from the keyboard (the
  // menu also opens on Enter and Space).
  const OPEN_KEYS = new Set(["Enter", " "]);
  function press(e) {
    const b = e.target instanceof Element && e.target.closest("[aria-haspopup]");
    if (!b) return;
    const row = b.closest('[id^="folder-"]');
    const rowId = row && FOLDER_ROW.exec(row.id);
    if (rowId) { pressed = { folder: rowId[1], at: Date.now() }; return; }
    for (let box = b, i = 0; box && i < TRIGGER_DEPTH; i++, box = box.parentElement) {
      const link = box.querySelector(CHAT_LINK);
      if (link) {
        pressed = { chat: link.getAttribute("href").slice(CHAT_PATH.length), at: Date.now() };
        return;
      }
    }
    // On a folder's page, a ⋯ outside the sidebar may be the folder's own (or
    // another, like its icon picker: that menu has no "Mark all as read", and is left alone).
    const page = FOLDER_PAGE.exec(location.pathname);
    if (page && !b.closest("#sidebar")) pressed = { folder: page[1], page: true, at: Date.now() };
  }
  addEventListener("pointerdown", press, true);
  addEventListener("keydown", (e) => { if (OPEN_KEYS.has(e.key)) press(e); }, true);

  // A menu just appeared: once it is drawn (next frame), it gets our items.
  function menuOpened(menu) {
    if (!pressed || Date.now() - pressed.at > MENU_AFTER_MS || menu.dataset.ocPush) return;
    const what = pressed;
    pressed = null;
    menu.dataset.ocPush = "seen";
    requestAnimationFrame(() => addItems(menu, what));
  }

  // The native item ours go after, if this menu is the one we know.
  function nativeItem(menu, icon) {
    const it = [...menu.querySelectorAll(MENU_BOX + " > " + MENU_ITEM)]
      .find((b) => !b.dataset[OURS] && b.querySelector("path")?.getAttribute("d")?.startsWith(icon));
    // Its label: the item's last div, holding all of the item's text.
    const text = it?.textContent.trim();
    const label = it && [...it.querySelectorAll("div")].pop();
    return it && text && label?.textContent.trim() === text ? it : null;
  }

  // For tests and tools: "ok" or "missing", per kind of menu.
  const CONTRACT = Object.freeze({ chat: "ocPushMenuContract", folder: "ocPushFolderMenuContract" });
  function contractMissing(kind) {
    window[CONTRACT[kind]] = "missing";
    if (logged.has(kind)) return;
    logged.add(kind);
    console.info(`oc-push: Open WebUI's ${kind} menu is not the one this script knows (0.13.0); nothing added.`);
  }

  // Our copies have none of the menu's own handlers: close it as a user does, with
  // Escape and, where that is not heard, a press outside it.
  const closeNative = () => {
    document.dispatchEvent(new KeyboardEvent(KEYDOWN, { key: "Escape", bubbles: true }));
    for (const type of ["pointerdown", "pointerup"]) document.body.dispatchEvent(new PointerEvent(type, { bubbles: true }));
  };

  // A copy of a native item, with our label and icon, after `prev`.
  function ourItem(native, prev, key, label, icon, onclick) {
    const item = native.cloneNode(true);
    item.dataset[OURS] = key;
    [...item.querySelectorAll("div")].pop().textContent = label;
    if (icon) {
      const svg = item.querySelector("svg");
      svg.setAttribute("stroke", "currentColor");
      svg.innerHTML = icon;
    }
    item.addEventListener("click", (e) => {
      e.stopPropagation();
      const r = item.getBoundingClientRect();
      closeNative();
      onclick(r);
    });
    prev.after(item);
    return item;
  }

  const muteLabel = (state) => state.muted === null ? null : state.label;

  async function addItems(menu, what) {
    const chat = what.chat;
    const native = nativeItem(menu, chat ? UNREAD_ICON : READ_ALL_ICON);
    if (!native) {
      // The folder page's other ⋯ menus (its icon picker) are not a folder menu.
      if (!what.page) contractMissing(chat ? "chat" : "folder");
      return;
    }
    window[CONTRACT[chat ? "chat" : "folder"]] = "ok";
    if (!store.get("token")) return;
    if (PUSH && mutes === null) await loadMutes().catch(() => {});
    if (PUSH && !chat) await loadFolders().catch(() => {});
    const put = () => {
      if (!menu.isConnected) return;
      let prev = native;
      if (chat && navigator.serviceWorker.controller) {
        // The service worker sends Open WebUI's own read event (as the notification's
        // button does); if that fails it opens the chat, which reads it.
        prev = ourItem(native, prev, "read", "Mark as read", null, () =>
          navigator.serviceWorker.controller?.postMessage({ type: "oc-push-act", action: "read", data: { chat_id: chat, url: CHAT_PATH + chat } }));
      }
      if (!hasDevices) return;   // nothing to mute: no device of this user gets pushes
      if (chat) {
        const state = bellState(chat);
        ourItem(native, prev, "mute", muteLabel(state) || "Mute notifications", BELL + (state.muted === null ? "" : SLASH),
          (r) => muteMenu(r, { chat, folder: folderKnown(chat) }));
      } else {
        const by = mutedFolder(what.folder);
        ourItem(native, prev, "mute", by ? fmt(until(FOLDERS, by)) + (by === what.folder ? "" : " (" + folderName(by) + ")") : "Mute folder",
          BELL + (by ? SLASH : ""), (r) => muteMenu(r, { folder: what.folder }));
      }
    };
    put();
    // The chat's folder (for the "muted by folder" label): the open chat's is known; another chat's is looked up in the folders'
    // chat lists while the menu is open, never by reading the chat (ELI-628), and the items are drawn again with it. A folder mute
    // is checked against the chat when chosen (chatIsIn).
    if (PUSH && chat && chatFolder.chat !== chat) {
      folderOfChat(chat).then((folder) => {
        if (folder === undefined) return;
        const drawn = folderKnown(chat);   // what the items say now: drawn again only when the folder is another
        lightFolders.set(chat, folder);
        window.ocPushFolderOf = { chat, folder };   // for tests and tools
        if (drawn === folder || !menu.isConnected) return;
        menu.querySelectorAll("[data-oc-push-item]").forEach((e) => e.remove());
        put();
      }).catch(() => {});
    }
    // Open WebUI may redraw the menu's items while it is open: put ours back.
    const watch = new MutationObserver(() => {
      if (!menu.isConnected) return watch.disconnect();
      if (!menu.querySelector("[data-oc-push-item]") && nativeItem(menu, chat ? UNREAD_ICON : READ_ALL_ICON)) {
        watch.disconnect();
        addItems(menu, what);
      }
    });
    watch.observe(menu, { childList: true, subtree: true });
  }

  new MutationObserver((records) => {
    for (const r of records) for (const n of r.addedNodes) {
      if (!(n instanceof Element)) continue;
      const menu = n.closest("[role=menu]") || n.querySelector("[role=menu]");
      if (menu) menuOpened(menu);
    }
  }).observe(document.documentElement, { childList: true, subtree: true });

  // A draft outlives closing the app and loading it again. Open WebUI keeps a chat's
  // draft in sessionStorage, which ends with the tab, and even in the same tab a load
  // ends with an empty box: its start clears the box, and a delayed save of that empty
  // box lands after its own restore (Chat.svelte, 0.13.2). So the text the person types
  // in a chat's box is copied to localStorage, under the user and the chat, as it is
  // typed (trusted input events only: never Open WebUI's own writes), and put back when
  // that chat is on screen with an empty box. Until the person types or sends there,
  // the box being emptied again (that late clear) puts it back again: Open WebUI's next
  // save then has it. The copy goes when a message is sent from that chat, when the
  // person empties the box, on a sign-out, and when its chat is gone. Text only: files
  // added to a draft are not kept. Not named "chat-input…": Open WebUI clears those
  // keys from localStorage on each load.
  const DRAFT_COPY = "oc-draft:", LINE = "\n";
  const COMPLETIONS = "/api/chat/completions", SIGNOUT = "/api/v1/auths/signout";   // oc-sw.js SIGNOUT_PATH
  const SIGNIN = /^\/api\/v1\/auths\/(signin|signup|ldap)$/;
  // The signed-in user: Open WebUI's token is a JWT whose payload has its id. 0.14.2+ keeps it in a cookie scripts cannot
  // read: there it is the account the server confirmed (textUser). "": not known, and nothing is kept, shown or sent.
  const tokenUser = () => {
    try {
      return JSON.parse(atob(store.get("token").split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).id || "";
    } catch (_) { return textUser; }
  };
  function setTextUser(id) {
    if (id === textUser) return;
    textUser = id;
    draftChat = "";   // its draft on this device is this account's
    putDraftBack();
    outboxNow();
    if (id) dropGoneDrafts();
  }
  const draftKey = (chat) => DRAFT_COPY + tokenUser() + ":" + chat;
  const dropKey = (k) => { try { localStorage.removeItem(k); } catch (_) {} };
  const draftKeys = (prefix = DRAFT_COPY) => {
    try { return Object.keys(localStorage).filter((k) => k.startsWith(prefix)); } catch (_) { return []; }
  };
  const messageBox = () => document.getElementById("chat-input");
  const boxText = (b) => (b.editor ? b.editor.getText({ blockSeparator: LINE }) : b.innerText).trim();
  let draftChat = "", draftText = null, touched = false;
  function draftOnScreen() {
    const chat = chatIdNow();
    if (chat === draftChat) return;
    draftChat = chat;
    touched = false;
    draftText = chat && tokenUser() ? store.get(draftKey(chat)) : null;
  }
  function putDraftBack() {
    draftOnScreen();
    const b = messageBox();
    if (!draftText || touched || !b?.editor || boxText(b)) return;
    fillBox(b, draftText);
  }
  function copyTyped() {
    const b = messageBox();
    if (!b || !draftChat) return;
    const text = boxText(b);
    draftText = text || null;
    if (text) store.set(draftKey(draftChat), text);
    else dropKey(draftKey(draftChat));
  }
  document.addEventListener("input", (e) => {
    if (!e.isTrusted || !messageBox()?.contains(e.target)) return;
    boxChanged();
    if (!tokenUser()) return;
    draftOnScreen();
    if (!draftChat) return;
    touched = true;
    // The editor takes the keystroke into its text from the DOM change, after this
    // event: read the box once it has.
    queueMicrotask(() => { copyTyped(); boxWritten(); });
  }, true);
  // What the editor does itself (all of it selected and deleted, cut, pasted, undone) comes with no input event: the box's
  // text before that event and after it. Not a send, which empties the box too.
  let textBefore = null;
  for (const type of [KEYDOWN, "cut", "paste", "drop"]) {
    document.addEventListener(type, (e) => {
      const b = messageBox();
      textBefore = e.isTrusted && b?.contains(e.target) && !sendIntent(e) ? boxText(b) : null;
    }, true);
    document.addEventListener(type, () => {
      const b = messageBox(), was = textBefore;
      textBefore = null;
      if (was === null || !b || boxText(b) === was) return;
      draftOnScreen();
      touched = true;
      if (tokenUser()) copyTyped();
      boxWritten();
    });
  }
  // The outbox (below) takes a text from the box: its copy goes. Its Edit puts one back
  // in the box: the copy holds it, as if typed.
  function setDraft(chat, text) {
    if (!chat || !tokenUser()) return;
    if (text) store.set(draftKey(chat), text);
    else dropKey(draftKey(chat));
    if (chat === draftChat) { draftText = text || null; touched = true; }
  }
  new MutationObserver(putDraftBack).observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  window.ocFetchLayer((draftFetch) => function (input, init) {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    if (url.origin === location.origin && url.pathname === SIGNOUT) {
      invalidate();
      setTextUser("");
      pageUser = "";
      signedOutHere = true;
      answered = false;
      draftKeys().forEach(dropKey);
      return revokePush().catch(() => {}).then(() => draftFetch.call(this, input, init));
    }
    if (url.origin === location.origin && SIGNIN.test(url.pathname)) { setTextUser(""); pageUser = ""; signedOutHere = false; }   // Open WebUI signs in without a load
    if (url.origin === location.origin && url.pathname === COMPLETIONS && init?.body) {
      let chat = "";
      try { chat = JSON.parse(init.body).chat_id || ""; } catch (_) {}   // not JSON: not a send
      if (chat) {
        dropKey(draftKey(chat));
        if (chat === draftChat) { draftText = null; touched = true; }
      }
    }
    const p = draftFetch.call(this, input, init);
    if (!answersRecorded && url.origin === location.origin && url.pathname === RENEWAL) p.then((r) => renewalAnswered(r.status)).catch(() => {});
    return p;
  });
  // Open WebUI answers a chat that is not there with 401 (get_chat_by_id), as it does a
  // token that is no good: a copy goes only when the token is good (the user's own read
  // answers) and the network's answer for its chat is that 401. Never offline, and never
  // on an answer from the service worker's copies (NOT_SAVED_HEADER, KEPT_HEADER).
  const NO_CHAT = 401;
  async function dropGoneDrafts() {
    const own = DRAFT_COPY + tokenUser() + ":";
    const list = tokenUser() ? draftKeys(own) : [];
    if (!list.length || !navigator.onLine) return;
    if (!(await call("/api/v1/auths/", null, OWN_FRESH).catch(() => null))?.id) return;
    const gone = (res) => res?.status === NO_CHAT && !res.headers.get(NOT_SAVED_HEADER) && !res.headers.get(KEPT_HEADER);
    const ask = (path) => fetch(path, {
      headers: { ...authHeaders(), [OWN_READ]: OWN_FRESH },
    }).then(async (res) => { await finished(res); return res; }).catch(() => null);
    for (const k of list) {
      const chat = k.slice(own.length);
      // The chat's pinned flag answers 200 for the user's own chat and the same 401 for one that is not there, in a few bytes
      // (ELI-628: the chat itself is megabytes). Only that 401 is asked again of the chat, which answers for a chat the user
      // does not own but may write in.
      if (gone(await ask("/api/v1/chats/" + chat + "/pinned")) && gone(await ask("/api/v1/chats/" + chat))) dropKey(k);
    }
  }
  dropGoneDrafts();

  // --- The outbox: a message sent with no network waits on this device and goes
  // once the network is back, with its chat on screen (FLUSH "open").
  // Two ways in. With no network (navigator.onLine false, offline open on), Send
  // (Enter, the send button) is caught before Open WebUI sees it: the text leaves
  // the box for the outbox. With a network that says it is there but carries
  // nothing ("lie-fi"), Open WebUI's own send fails on the network: its request's
  // message goes to the outbox. A socket that is reconnecting while HTTP works is
  // neither: Open WebUI sends fine then.
  // Each entry, kept in IndexedDB (it outlives the app): the chat, the message it
  // follows, the chat's models, the text, when. The uuid is only this device's key.
  // Not taken: a new chat (no chat yet), a chat not saved on this device, a message
  // with files; each says why and leaves the text in the box. A browser that keeps
  // nothing (private mode, no quota) catches nothing: Open WebUI's own send runs,
  // and the offline pill says it fails.
  // Going out: the chat is read from the server first, under a lock per chat
  // (navigator.locks: two tabs never send it twice). Already there (a user message
  // with the same text after the same message, or since it was queued): dropped,
  // nothing sent. Chat deleted, or one of its models gone: kept, with the reason,
  // never sent elsewhere. Otherwise the texts, joined as Open WebUI joins its own
  // queue, go into Open WebUI's box and its Send: a reply still running takes them
  // into Open WebUI's own queue. An entry is dropped only once the server has it.
  // Entries of a chat not on screen: a pill says how many wait and where, and opens it.
  const OUTBOX_DB = "oc-outbox", OUTBOX_STORE = "entries", OUTBOX_VERSION = 1, BY_CHAT = "chat";
  const OUTBOX_LOCK = "oc-outbox-";        // + chat id
  const OUTBOX_ID = "oc-outbox", OTHERS_PILL = "oc-outbox-elsewhere";
  const JOIN = "\n\n";                    // Open WebUI joins its own queued messages so
  const SEND_BUTTON = "send-message-button";
  const POST = "POST", ENTER = "Enter", CLICK = "click", USER_ROLE = "user";
  const UNAUTHORIZED = 401, FORBIDDEN = 403, NOT_FOUND = 404;
  const GONE_STATUS = new Set([UNAUTHORIZED, FORBIDDEN, NOT_FOUND]);   // Open WebUI's answers for a chat that is not there
  const WAITING = "Waiting for the network";
  const SENDING = "Sending…";
  const LATER = "The server didn't take it yet. It's tried again when you come back to the app or open this chat.";
  const NO_ANSWER = "Waiting for the server to answer";
  const BOX_FULL = "Goes once the message box is empty";
  const OLDER = "Not sent yet";
  const REFUSED = "Not sent: the server refused it";
  const COPIED = "Copied", COPY_FAILED = "Couldn't copy";
  const NO_ACCOUNT = "Offline: your account isn't confirmed yet. Your text stays in the box.";
  const CHAT_GONE = "Not sent: this chat no longer exists";
  const MODEL_GONE = "Not sent: this chat's model is no longer available";
  const NEW_CHAT_OFFLINE = "Offline: a new chat needs the network. Your text stays in the box.";
  const NOT_SAVED_OFFLINE = "Offline: this chat isn't saved on this device. Your text stays in the box.";
  const FILES_OFFLINE = "Offline: a message with files can't wait for the network. Your text stays in the box.";
  const QUEUED_LIE_FI = "No network: your message waits on this device and goes when it's back.";
  const KEEP_FAILED = "Couldn't keep this message on the device. Your text stays in the box.";
  const MAX_OTHERS_TITLE = 40;
  const FLUSH_TEXT_LIMIT = 100000;   // a text longer than this is no message (Open WebUI's draft limit is far below)

  const idb = (r) => new Promise((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
  const tx = (mode, fn) => new Promise((ok, no) => {
    const t = outboxDb.transaction(OUTBOX_STORE, mode);
    const r = fn(t.objectStore(OUTBOX_STORE));
    t.oncomplete = () => ok(r?.result);
    t.onerror = t.onabort = () => no(t.error);
  });
  // One user's entries are never shown to, or sent as, another (tokenUser).
  const PROBE_KEY = "oc-outbox-probe";
  const outboxReady = (async () => {
    try {
      const open = indexedDB.open(OUTBOX_DB, OUTBOX_VERSION);
      open.onupgradeneeded = () => open.result.createObjectStore(OUTBOX_STORE, { keyPath: "uuid" }).createIndex(BY_CHAT, "chat");
      outboxDb = await idb(open);
      // A browser that opens the database but refuses writes (no quota) keeps nothing either.
      await tx("readwrite", (st) => st.put({ uuid: PROBE_KEY, chat: "" }));
      await tx("readwrite", (st) => st.delete(PROBE_KEY));
    } catch (_) {
      outboxDb = null;
    }
    showPills();
  })();
  async function outbox(chat) {
    if (!outboxDb) return [];
    const me = tokenUser();
    if (!me) return [];
    const all = await tx("readonly", (st) => (chat ? st.index(BY_CHAT).getAll(chat) : st.getAll()));
    return all.filter((x) => x.uuid !== PROBE_KEY && x.user === me).sort((a, b) => a.at - b.at);
  }
  const keep = (x) => tx("readwrite", (st) => st.put(x));
  const drop = (list) => tx("readwrite", (st) => { for (const x of list) st.delete(x.uuid); });
  // Changes entries read earlier, as they are now: one deleted since stays deleted, one that got its account keeps it.
  const update = (list, change) => tx("readwrite", (st) => {
    for (const x of list) {
      const r = st.get(x.uuid);
      r.onsuccess = () => { if (r.result && r.result.user === x.user) st.put({ ...r.result, ...change(r.result) }); };
    }
  });
  const mark = (list, reason) => update(list, () => ({ reason }));

  // Open WebUI's message box is a TipTap editor; its element holds it (`.editor`).
  // Its text (boxText, above): one line per paragraph, as Open WebUI reads it.
  const esc = (t) => t.replace(/[&<>]/g, (c) => `&#${c.charCodeAt(0)};`);
  // A text into the box as Open WebUI's own typing would leave it: a paragraph a line.
  function fillBox(box, text) {
    if (!box.editor) return false;
    box.editor.commands.setContent(text.split(LINE).map((l) => `<p>${esc(l)}</p>`).join(""), true);
    return true;
  }
  // The cursor after the box's text, now. The editor's own command moves the focus on the next frame: keys pressed until then
  // went to the page, and with a slow frame an edited message lost its change, its Enter too.
  function typeOn(box) {
    if (!box.editor) return;
    box.editor.commands.focus("end");
    box.editor.view.focus();
  }
  const same = (a, b) => String(a ?? "").replace(/\s+/g, " ").trim() === String(b ?? "").replace(/\s+/g, " ").trim();
  const filesInDraft = (chat) => {   // Open WebUI's own draft of the box (sessionStorage), with its files
    try { return (JSON.parse(sessionStorage.getItem("chat-input-" + chat) || "{}").files || []).length > 0; } catch (_) { return false; }
  };
  function clearBox(box) {
    if (box.editor) return box.editor.commands.clearContent(true);
    box.focus();
    document.execCommand("selectAll");
    document.execCommand("delete");
  }
  // The chat as the server has it now; GONE_CHAT when it is not there; nothing when
  // the network did not answer (the worker's kept copy, or its "not saved" error).
  const GONE_CHAT = "gone";
  // Null too when the login is not (or no longer) the account whose texts these are: a 401 then says nothing about the chat.
  const fromServer = async (chat) => {
    const user = (await session().catch(() => null))?.id;
    if (!user) return null;
    if (user !== tokenUser()) {
      if (!store.get("token")) confirmTexts(user);   // another account is signed in now: this page's texts are not its
      return null;
    }
    return fetch("/api/v1/chats/" + chat, {
      headers: { ...authHeaders(), [OWN_READ]: OWN_FRESH },
    }).then(async (r) => {
      const ofServer = !r.headers.has(KEPT_HEADER) && !r.headers.has(NOT_SAVED_HEADER);
      if (ofServer && r.ok) return r.json();
      await finished(r);
      if (!ofServer) return null;
      // Open WebUI's 401 is also a login that ran out just now: gone only if the account still answers.
      return GONE_STATUS.has(r.status) ? session().then((u) => (u?.id === user ? GONE_CHAT : null)) : null;
    }).catch(() => null);
  };
  const kept = (chat) => fetch("/api/v1/chats/" + chat, {
    headers: { ...authHeaders(), [OWN_READ]: OWN_KEPT },
  }).then(jsonOrNull).catch(() => null);
  const modelIds = () => fetch("/api/models", { headers: authHeaders() })
    .then(jsonOrNull).then((j) => (j?.data ? new Set(j.data.map((m) => m.id)) : null), () => null);
  // Already sent: a user message with this text after the message the first entry
  // followed, or written since it was queued (this device's clock, as Open WebUI stamps it).
  const taken = (server, x) => (x.sentAs || []).some((id) => server?.chat?.history?.messages?.[id]);
  const alreadySent = (server, first, text) => Object.values(server?.chat?.history?.messages || {}).some((m) =>
    m.role === USER_ROLE && same(m.content, text) &&
    ((first.parent && m.parentId === first.parent) || m.timestamp >= Math.floor(first.at / MS_PER_S)));

  // `auto`: goes by itself once the network is back. An entry without it was written before ELI-713's repair, may be days old
  // and its chat moved on: it goes only when the person says so (its Send).
  // `sentAs`: the message ids it was sent with and no answer came: the server may have it (taken()).
  // `user`: who wrote it, taken when it was sent. By the time it is stored another account can be signed in. "": not known
  // yet, so it is kept like those with no account (claimUnowned).
  async function add({ user, chat, text, parent, models, title, at = Date.now(), sentAs = [] }) {
    await keep({ uuid: crypto.randomUUID(), user, chat, parent, models, title, text, at, auto: !!user, sentAs });
    drawOutbox();
  }
  // Send with no network: the box's text goes to the outbox. The box empties at
  // once, as a send does (the next message can be typed right away), and gets the
  // text back if it could not be kept.
  async function queueFromBox(box, text) {
    const chat = chatIdNow(), user = tokenUser();
    if (!user) return notice(NO_ACCOUNT);
    if (!chat) return notice(NEW_CHAT_OFFLINE);
    if (parked === chat) return notice(NOT_SAVED_OFFLINE);
    if (filesInDraft(chat)) return notice(FILES_OFFLINE);
    const at = Date.now();   // the order they were sent in, whatever finishes first below
    clearBox(box);
    try {
      const c = await kept(chat);   // the copy on this device: the message it ends with, its models, title
      await add({ user, chat, text, parent: c?.chat?.history?.currentId ?? null, models: c?.chat?.models ?? [], title: c?.title || "", at });
      if (tokenUser() === user) setDraft(chat, "");
    } catch (_) {
      const now = document.getElementById("chat-input");
      if (now && chatIdNow() === chat && tokenUser() === user) fillBox(now, [text, boxText(now)].filter(Boolean).join(LINE));
      notice(KEEP_FAILED);
    }
  }
  const sendIntent = (e) => (e.type === KEYDOWN
    ? e.key === ENTER && !e.shiftKey && !e.isComposing && !!e.target?.closest?.("#chat-input")
    : !!e.target?.closest?.("#" + SEND_BUTTON));
  for (const type of [KEYDOWN, CLICK]) {
    document.addEventListener(type, (e) => {
      if (sendIntent(e) && messageBox() && boxText(messageBox())) touched = true;   // Open WebUI empties the box now, before its request: a draft put back in it stays out
      if (navigator.onLine || !offline || !outboxDb || !sendIntent(e)) return;
      const box = document.getElementById("chat-input");
      const text = box ? boxText(box) : "";
      if (!text) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      queueFromBox(box, text);
    }, true);
  }

  // Open WebUI's send (one request: the server writes the user message and answers).
  // A network failure ("lie-fi"): its message goes to the outbox, and the page,
  // which shows it as failed, is stale until reloaded. Any other answer from the
  // network: a chance to send what waits. When the outbox's own send fails on the
  // network too, the messages wait for the next load (or the person) and the page
  // is not reloaded again: with reads getting through and sends not, each load's
  // send failed and reloaded the page again, about once a second (ELI-586).
  let stale = "";            // a chat whose page shows a send that never reached the server
  // A chat whose outbox's own send failed, and why. No more tries on it until something real happens (again()): the network
  // or Open WebUI's socket comes back, the app comes to the front, the chat is opened. One try for each, never a timer.
  let held = "", heldWhy = "", socketLost = false;
  let unread = "";           // a chat the server gave no answer for when it was read before a send
  function hold(chat, why) {
    socketLost = false;
    held = window.ocOutboxHeld = chat;   // ocOutboxHeld: for tests and tools
    heldWhy = why;
  }
  function again() {
    if (navigator.onLine) held = window.ocOutboxHeld = heldWhy = "";
    outboxNow();
  }
  let sending = null;        // the outbox's own send on its way: {user, chat, list, text, done}, `out` once Open WebUI sent it
  const sendBody = (init) => { try { return typeof init?.body === TEXT ? JSON.parse(init.body) : null; } catch (_) { return null; } };
  // `user`, `title`: as they were when the message left.
  const keeping = new Set();   // ids of failed messages being kept now: a request that passed here twice is kept once
  async function sendFailed(body, user, title) {
    const chat = body?.chat_id, msg = body?.user_message;
    if (!chat || typeof msg?.content !== TEXT || !outboxDb || keeping.has(msg.id)) return;
    if (msg.id) keeping.add(msg.id);
    try {
      if ((body.files || msg.files || []).length || !(await readOfflineOn())) return;
      if (msg.id && (await tx("readonly", (st) => st.getAll())).some((x) => x.sentAs?.includes(msg.id))) return;
      await add({ user, chat, text: msg.content, parent: body.parent_id ?? msg.parentId ?? null,
        models: msg.models || [body.model].filter(Boolean), title, sentAs: [msg.id].filter(Boolean) });
      stale = chat;
      if (user !== tokenUser()) return;   // it waits for the account that wrote it
      notice(QUEUED_LIE_FI);
      // Its one try, now: on a quiet page no other answer may come for a minute to start it. Or after the send on its way.
      if (flushing) another = true;
      else outboxNow();
    } catch (_) {
    } finally {
      keeping.delete(msg.id);
    }
  }
  // The outbox's own send goes for the account that wrote it, or not at all. With the cookie the Worker checks the account
  // and sends, with the one cookie the request came with (index.js boundSend): a check here could be overtaken by another
  // tab's sign-in. With a token, the one this send carries is read now.
  const BOUND_SEND = "/oc-push-state", REFUSED_HEADER = "x-oc-refused";   // index.js
  // Answers that say nothing about the message itself: the login ran out, too many requests, the server or a proxy is down.
  const CONFLICT = 409;   // to a send: its parent is not on the server, or its own id already is (taken())
  const TIMED_OUT = 408, TOO_EARLY = 425, TOO_MANY = 429, SERVER_ERRORS = 500;
  const tryLater = (status) => status >= SERVER_ERRORS || [UNAUTHORIZED, TIMED_OUT, TOO_EARLY, TOO_MANY].includes(status);
  // How the outbox's own send was answered: true (the server has it), or why it is still here.
  async function answerOf(res) {
    if (res.ok) return (await res.clone().json().catch(() => null))?.status === true || { why: LATER };
    if (res.headers.get(REFUSED_HEADER)) return { account: true };
    if (tryLater(res.status)) return { why: LATER };
    // Open WebUI says why it refuses. Without that it was not Open WebUI (a proxy, a Worker of before boundSend).
    const detail = (await res.clone().json().catch(() => null))?.detail;
    return detail ? { refused: typeof detail === TEXT ? REFUSED + " (" + detail + ")" : REFUSED } : { why: LATER };
  }
  async function sendBound(outboxFetch, init, body) {
    const mine = sending, id = body.user_message?.id;
    // Before it leaves: without an answer, this id says later whether the server has it.
    if (id) await update(mine.list, (x) => ({ sentAs: [...(x.sentAs || []), id] }));
    if (store.get("token")) {
      return tokenUser() === mine.user ? outboxFetch.call(window, COMPLETIONS, init)
        : new Response(null, { status: FORBIDDEN, headers: { [REFUSED_HEADER]: "account" } });
    }
    return outboxFetch.call(window, BOUND_SEND, {
      method: POST, credentials: "same-origin", cache: "no-store", redirect: "error", signal: init?.signal, body: init.body,
      headers: { "Content-Type": "application/json", "x-oc-account": mine.user, "x-oc-send": "1" },
    });
  }
  window.ocFetchLayer((outboxFetch) => function (input, init) {
    const req = input instanceof Request ? input : null;
    const url = new URL(req ? req.url : String(input), location.href);
    const isSend = url.origin === location.origin && (init?.method || req?.method || GET).toUpperCase() === POST && url.pathname === COMPLETIONS;
    const body = isSend ? sendBody(init) : null, writer = tokenUser(), title = document.title;
    // The outbox's own send: the first with its text after its click. Another one in that chat is the person's.
    const own = sending && !sending.out && body?.chat_id === sending.chat && same(body.user_message?.content, sending.text) ? sending : null;
    if (own) own.out = true;
    // Written while what comes before it has not reached the server: refused then for its parent, not for itself.
    const behind = !own && !!body?.chat_id && (sending?.chat === body.chat_id || stale === body.chat_id);
    const p = (own && sendBound(outboxFetch, init, body)) || outboxFetch.call(this, input, init);
    if (url.origin !== location.origin) return p;
    if (isSend) {
      return p.then((res) => {
        if (own) {
          if (!res.ok) stale = body.chat_id;   // the page shows a send that failed
          answerOf(res).then(own.done);
        } else if (behind && [CONFLICT, TOO_EARLY].includes(res.status)) sendFailed(body, writer, title);
        return res;
      }, (err) => {
        if (own) {   // its entries are still there
          stale = own.chat;
          own.done({ why: WAITING });
          notice(QUEUED_LIE_FI);
        } else if (err instanceof TypeError) sendFailed(body, writer, title);
        throw err;
      });
    }
    p.then((res) => {
      if (!res.ok) return;
      if (url.pathname.startsWith("/api/v1/") && url.pathname !== RENEWAL && !new Headers(init?.headers).has(OWN_READ)) {
        answered = true;
        if (!running && !store.get("token") && !textUser && !pageUser && !signedOutHere) run();
      }
      if (waitingHere > 0 || reloadDue) flush();
    }, () => {});
    return p;
  });

  // Messages an earlier version kept with no account (Open WebUI's cookie sign-in, ELI-713). Whose they are, only their chat
  // can say: the account signed in now OWNS it (being able to read it is not enough), and no other account ever wrote in it
  // (a chat shared to be continued). Then the account is saved with them, and they show like any older one, for the person to
  // send. Anything else (not the owner, no answer, chat gone, no chat yet): not shown, not sent, not deleted.
  // Left: someone allowed to write in that chat whose very first message there is the one that waits.
  const judged = new Set();   // account and chat the server has answered for on this page
  let claiming = null;
  const onlyWriter = (server, me) => server.user_id === me &&
    Object.values(server.chat?.history?.messages || {}).every((m) => m.role !== USER_ROLE || !m.user_id || m.user_id === me);
  async function claimUnowned() {
    const me = tokenUser();
    if (!me || !outboxDb || !navigator.onLine) return;
    const unowned = (await tx("readonly", (st) => st.getAll())).filter((x) => !x.user && x.chat && x.uuid !== PROBE_KEY);
    const here = chatIdNow();
    const chats = [...new Set(unowned.map((x) => x.chat))].sort((a, b) => (b === here) - (a === here));   // the one on screen first
    for (const chat of chats) {
      if (judged.has(me + chat)) continue;
      const server = await fromServer(chat);
      if (tokenUser() !== me) return;
      if (!server) continue;   // no answer: asked again on the next event
      judged.add(me + chat);
      if (server === GONE_CHAT || !onlyWriter(server, me)) continue;
      await update(unowned.filter((x) => x.chat === chat), () => ({ user: me }));
      drawOutbox();
    }
  }
  const claim = () => claiming ||= claimUnowned().catch(() => {}).finally(() => { claiming = null; });

  // Going out, for the chat on screen.
  // OFFLINE turned off (the worker's mark): nothing is kept, sent or registered by itself any more. What waits
  // is still shown, and goes on the person's own Send.
  let offlineOn = true;
  const tapped = new Set();   // entries the person sent with offline mode off
  const readOfflineOn = async () => { offlineOn = !(await switchedOff()); return offlineOn; };
  const goes = (x) => x.auto && (offlineOn || tapped.has(x.uuid));
  let waitingHere = 0, flushing = false, another = false;   // another: a message came to wait while one was on its way
  async function flush() {
    const chat = chatIdNow();
    if (!outboxDb || flushing || !navigator.onLine || !chat || parked === chat || held === chat) return;
    flushing = true;
    try {
      const run = () => flushChat(chat);
      await (navigator.locks ? navigator.locks.request(OUTBOX_LOCK + chat, run) : run());
    } catch (_) {
    } finally {
      flushing = false;
      if (another) outboxNow();
      else drawOutbox();
      another = false;
    }
  }
  // Taken back by the person (Edit, Delete) on this page, known at once; the entry goes from the device a moment later.
  const takenBack = new Set();
  const takeBack = (x) => {
    if (sending?.clicked && sending.list.some((y) => y.uuid === x.uuid)) return false;   // too late
    takenBack.add(x.uuid);
    return true;
  };
  // What goes by itself now. One with a reason was refused: it stays for the person (Edit, Copy, Delete).
  const ready = async (chat) => (await outbox(chat)).filter((x) => goes(x) && !x.reason && !takenBack.has(x.uuid));
  const still = async (chat, list) => {
    const now = await ready(chat);
    return list.every((x) => now.some((y) => y.uuid === x.uuid));
  };
  // Text in the box, or a draft from before that is about to be put back in it.
  const writing = (box) => {
    draftOnScreen();
    return !!boxText(box) || (!touched && !!draftText);
  };
  // A load of the page that shows a send as failed takes the keys pressed during it: not with text in the box, and not when
  // the person typed since this look at the chat began (`before`), even if the box is empty again. Then: another look.
  let strokes = 0, reloadDue = false;
  function reloadStale(before) {
    const box = messageBox();
    const busy = !!box && writing(box);
    reloadDue = busy || strokes !== before;
    if (!reloadDue) location.reload();
    else if (!busy) another = true;
  }
  // The outbox's text out of the box again; what the person typed beside it stays, as their draft.
  function takeOut(box, chat, text) {
    const all = boxText(box);
    if (!all.includes(text)) return;
    const rest = all.replace(text, () => "").trim();
    if (!rest) return clearBox(box);
    fillBox(box, rest);
    typeOn(box);
    if (chatIdNow() === chat) setDraft(chat, rest);
  }
  async function flushChat(chat) {
    const before = strokes;
    await readOfflineOn();
    let list = await ready(chat);
    if (chatIdNow() !== chat || (!list.length && !(reloadDue && stale === chat))) return;
    const server = await fromServer(chat);
    unread = server ? "" : chat;
    if (!server) return;   // no network after all
    if (server === GONE_CHAT) return mark(list, CHAT_GONE);
    if (!list.length) return chatIdNow() === chat ? reloadStale(before) : undefined;   // put off while the person wrote
    // A try that got no answer may have reached the server: what it has is not sent again.
    const there = list.filter((x) => taken(server, x));
    if (there.length) {
      await drop(there);
      list = list.filter((x) => !there.includes(x));
      if (!list.length) {
        if (stale === chat) reloadStale(before);   // the page shows it as failed
        return;
      }
    }
    const text = list.map((x) => x.text).join(JOIN);
    if (alreadySent(server, list[0], text)) return drop(list);
    const models = [...new Set(list.flatMap((x) => x.models || []))];
    if (models.length) {
      const have = await modelIds();
      if (have && models.some((m) => !have.has(m))) return mark(list, MODEL_GONE);
    }
    if (!(await still(chat, list))) return void (another = true);   // Edit or Delete meanwhile: from the start, with what is left
    // The page shows a send that failed on the network: a fresh load first (its load sends what waits).
    if (stale === chat) return reloadStale(before);
    await writable(chat);
    const box = chatIdNow() === chat ? messageBox() : null;
    if (!box || writing(box) || text.length > FLUSH_TEXT_LIMIT) return;   // the person is writing: next time
    if (!fillBox(box, text)) return;
    if (!same(boxText(box), text)) { clearBox(box); return; }
    const sent = new Promise((ok) => { sending = { user: list[0].user, chat, list, text, done: ok }; });
    // After Open WebUI has read the box (its own update runs on the next frame).
    await new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok)));
    // The last look, with nothing to wait for between it and the click: still to be sent, and the box holds that and no more.
    // (The person's own Enter in between has sent it: sending.out.)
    const goesOn = await still(chat, list).catch(() => false);
    // Not from a kept copy that came on screen meanwhile (locked()): once the server's is there.
    if (!sending.out && (!goesOn || locked() || chatIdNow() !== chat || !same(boxText(box), text))) {
      sending = null;
      another = !goesOn || locked();
      return takeOut(box, chat, text);
    }
    sending.clicked = true;
    if (!sending.out) document.getElementById(SEND_BUTTON)?.click();
    drawOutbox();   // "Sending…"
    // Open WebUI empties its box when it takes a message, before it sends it, and leaves the text in when it does not.
    // (No frames are drawn in the background: its answer may come first.)
    await Promise.race([sent, new Promise((ok) => requestAnimationFrame(() => requestAnimationFrame(ok)))]);
    if (!sending.out && same(boxText(box), text)) sending.done({ why: LATER });
    const answer = await sent;
    const out = sending.out;
    sending = null;
    if (!out && chatIdNow() === chat && same(boxText(box), text)) clearBox(box);
    if (answer === true) return drop(list);
    if (answer.why) hold(chat, answer.why);
    else if (answer.account) return askTexts();   // another account is signed in: kept for its own, no more tries here
    else {
      const now = await fromServer(chat);   // refused, but an earlier try may be why (409: it is there already)
      const mine = await outbox(chat).then((l) => l.filter((x) => list.some((y) => y.uuid === x.uuid)));
      const has = now && now !== GONE_CHAT ? mine.filter((x) => taken(now, x)) : [];
      if (has.length) await drop(has);
      await mark(mine.filter((x) => !has.includes(x)), now === GONE_CHAT ? CHAT_GONE : answer.refused);
    }
  }

  // What a message that goes by itself waits for: only what is true now.
  function waitsFor(x) {
    if (sending?.list.some((y) => y.uuid === x.uuid)) return SENDING;
    if (!navigator.onLine) return WAITING;
    if (held === x.chat) return heldWhy;
    if (unread === x.chat) return NO_ANSWER;
    const box = document.getElementById("chat-input");
    return box && boxText(box) ? BOX_FULL : SENDING;
  }
  // The entries of the chat on screen, above its message box; a pill for the others.
  function bubble(x) {
    const b = document.createElement("div");
    b.className = "oc-outbox-item";
    b.dataset.uuid = x.uuid;
    b.dir = "auto";
    b.style.cssText = "align-self:flex-end;max-width:85%;margin:4px 0;padding:8px 12px;border-radius:16px;" +
      "background:#8882;white-space:pre-wrap;word-break:break-word;font:inherit";
    const t = document.createElement("div");
    t.textContent = x.text;
    const foot = document.createElement("div");
    foot.style.cssText = "display:flex;gap:10px;align-items:center;margin-top:4px;font-size:12px;opacity:.7";
    const state = document.createElement("span");
    state.textContent = x.reason || (goes(x) ? waitsFor(x) : OLDER);
    state.setAttribute("role", "status");
    const btn = (text, fn) => {
      const k = document.createElement("button");
      k.type = "button";
      k.textContent = text;
      k.style.cssText = "background:none;border:0;padding:0;color:inherit;text-decoration:underline;cursor:pointer;font:inherit";
      k.onclick = fn;
      return k;
    };
    if (!goes(x)) {
      foot.append(btn("Send", async () => {
        tapped.add(x.uuid);
        await update([x], () => ({ auto: true, reason: "" }));
        again();
      }));
    }
    foot.append(state);
    if (sending?.list.some((y) => y.uuid === x.uuid)) {   // on its way: nothing to change
      b.append(t, foot);
      return b;
    }
    foot.append(btn("Edit", async () => {
      const box = messageBox();
      if (!box || boxText(box) || !takeBack(x)) return;
      fillBox(box, x.text);
      setDraft(x.chat, x.text);
      typeOn(box);
      await drop([x]);
      drawOutbox();
    }), btn("Copy", () => navigator.clipboard.writeText(x.text).then(() => notice(COPIED), () => notice(COPY_FAILED))), btn("Delete", async () => {
      if (!takeBack(x)) return;
      await drop([x]);
      drawOutbox();
    }));
    b.append(t, foot);
    return b;
  }
  async function drawOutbox() {
    await outboxReady;
    await readOfflineOn();
    const here = chatIdNow();
    const all = await outbox().catch(() => []);
    const list = all.filter((x) => x.chat === here);
    waitingHere = list.length;
    const form = composer();
    let wrap = document.getElementById(OUTBOX_ID);
    if (!list.length || !form) wrap?.remove();
    else {
      if (!wrap || wrap.nextElementSibling !== form) {
        wrap?.remove();
        wrap = document.createElement("div");
        wrap.id = OUTBOX_ID;
        wrap.style.cssText = "display:flex;flex-direction:column;padding:0 12px";
        form.parentElement.insertBefore(wrap, form);
      }
      wrap.replaceChildren(...list.map(bubble));
    }
    if (list.length) redraw.observe(document.documentElement, { childList: true, subtree: true });
    else redraw.disconnect();
    elsewhere(all.filter((x) => x.chat !== here));
  }
  // Open WebUI draws the box again (another chat, its first render): the entries again.
  const redraw = new MutationObserver(() => { if (waitingHere && !document.getElementById(OUTBOX_ID)) drawOutbox(); });
  // Open WebUI leaves a deleted chat for its home page, so its waiting messages are
  // shown here too: checked with the server once online, and a tap puts their text
  // back in the box on screen (when it is empty) instead of losing it.
  const checked = new Set();   // chats the server was asked about on this page
  async function elsewhere(others) {
    const shown = document.getElementById(OTHERS_PILL);
    if (!others.length || !navigator.onLine) return shown?.remove();
    for (const c of new Set(others.filter((x) => !x.reason).map((x) => x.chat))) {
      if (checked.has(c)) continue;
      checked.add(c);
      if ((await fromServer(c)) === GONE_CHAT) await mark(others.filter((x) => x.chat === c), CHAT_GONE);
    }
    const all = (await outbox().catch(() => [])).filter((x) => x.chat !== chatIdNow());
    if (!all.length) return document.getElementById(OTHERS_PILL)?.remove();
    const first = all[0];
    const mine = all.filter((x) => x.chat === first.chat);
    const n = mine.length;
    const title = (first.title || "a chat").slice(0, MAX_OTHERS_TITLE);
    const words = `${n} ${n === 1 ? "message" : "messages"}`;
    const p = document.getElementById(OTHERS_PILL) || document.createElement("a");
    p.id = OTHERS_PILL;
    p.setAttribute("role", "status");
    p.style.cssText = pill + ";top:104px;padding:6px 14px;text-decoration:none;color:#fff";
    if (first.reason === CHAT_GONE) {
      p.removeAttribute("href");
      p.textContent = `${words} not sent: ${title} was deleted. Tap to put ${n === 1 ? "it" : "them"} in the box.`;
      p.onclick = async () => {
        const box = document.getElementById("chat-input");
        if (!box || boxText(box) || first.user !== tokenUser() || !fillBox(box, mine.map((x) => x.text).join(JOIN))) return;
        await drop(mine);
        drawOutbox();
      };
    } else {
      p.href = "/c/" + first.chat;   // a same-origin link: SvelteKit opens it without a load
      p.onclick = null;
      p.textContent = first.reason || !goes(first) ? `${words} not sent in ${title}` : `${words} waiting in ${title}`;
    }
    if (!p.isConnected) document.body.appendChild(p);
  }
  const outboxNow = () => { drawOutbox().then(flush).then(claim); };
  addEventListener("online", again);
  addEventListener("offline", outboxNow);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === VISIBLE) again(); });
  function boxWritten() {   // by the person. The box emptied by hand: what waited for that goes
    strokes += 1;
    boxChanged();
    const box = messageBox();
    if ((waitingHere || reloadDue) && box && !boxText(box)) outboxNow();
  }
  window.ocOutbox = { flush, entries: outbox };   // for tests and tools, like ocPushState

  window.ocPushEnable = enable;
  window.ocPushMute = (seconds, id = chatIdNow()) => setMute(CHATS, id, seconds);
  window.ocPushMuteFolder = (seconds, id = chatFolder.folder) => setMute(FOLDERS, id, seconds);
  window.ocPushReady = run();
})();

// --- Open WebUI's start after a network change (ELI-352, ELI-360). A network
// change while the app loads fails Open WebUI's own files, and the app never comes
// up: the import of SvelteKit itself fails (a blank page), or a part of the page
// fails and SvelteKit draws Open WebUI's error page ("500: Internal Error") in
// place of the app. Nothing retries either. Both failures are events, read here
// instead of the page: Vite's import wrapper dispatches "vite:preloadError" for a
// part that does not come, and index.html imports SvelteKit with no catch, so that
// failure is an "unhandledrejection". After one of them, and before the app is up,
// this reloads the app once, when the server can be reached again: at once, or on
// the next 'online' or network change. A guard in sessionStorage, cleared by a load
// that gets to the app, keeps it to one reload: a page that fails again stays as it
// is. A part that fails once the app is up (a dialog opened offline) reloads
// nothing. Apart from the push part above, so it also runs where push is not
// offered. The service worker also asks for a reload when the app it gave from its
// cache turns out to be from another Open WebUI version (oc-sw.js "oc-new-version").
(() => {
  const RELOADED = "ocReloadedAfterError";
  const VERSION_RELOADED = "ocReloadedForVersion";
  const NEW_VERSION = "oc-new-version";
  const PROBE = "/_app/version.json";   // HEAD: the service worker leaves it to the network
  const SPLASH = "splash-screen";       // Open WebUI's, gone once its layout is drawn
  // A browser's message for an import that did not come (Chromium, Firefox, Safari).
  const LOST_IMPORT = /dynamically imported module|Importing a module script failed/;
  const session = {
    get: (k) => { try { return sessionStorage.getItem(k); } catch (_) { return null; } },
    set: (k, v) => { try { sessionStorage.setItem(k, v); } catch (_) {} },
    drop: (k) => { try { sessionStorage.removeItem(k); } catch (_) {} },
  };

  let failed = false, up = false, probing = false;
  async function recover() {
    if (probing || !failed || session.get(RELOADED)) return;
    probing = true;
    try {
      const r = await fetch(PROBE, { method: "HEAD", cache: "no-store" });
      if (!r.ok) return;
    } catch (_) {
      return;   // still no network: the next 'online' or network change tries again
    } finally {
      probing = false;
    }
    session.set(RELOADED, "1");
    location.reload();
  }
  const lost = () => {
    if (up) return;
    failed = true;
    recover();
  };
  // Never preventDefault: Vite then rethrows, and SvelteKit still shows its page.
  addEventListener("vite:preloadError", lost);
  addEventListener("unhandledrejection", (e) => {
    if (LOST_IMPORT.test(String(e.reason?.message ?? e.reason))) lost();
  });

  const watch = new MutationObserver(() => {
    if (failed || document.getElementById(SPLASH)) return;
    watch.disconnect();
    up = true;
    session.drop(RELOADED);
    session.drop(VERSION_RELOADED);
  });
  watch.observe(document.documentElement, { childList: true, subtree: true });
  addEventListener("online", recover);
  navigator.connection?.addEventListener?.("change", recover);
  // The kept app turned out to be another Open WebUI version: reload once onto the
  // server's own (the service worker dropped what it kept). Its own guard, cleared
  // the same way, so a version reload and an error-page reload never block each other.
  navigator.serviceWorker?.addEventListener("message", (e) => {
    if (e.data?.type !== NEW_VERSION || session.get(VERSION_RELOADED)) return;
    session.set(VERSION_RELOADED, "1");
    location.reload();
  });
  navigator.serviceWorker?.startMessages?.();
  navigator.serviceWorker?.controller?.postMessage({ type: "oc-version-check" });
})();

// --- Open WebUI's start reads after a network change (ELI-362, ELI-374). A change of
// network fails every request on its way (ERR_NETWORK_CHANGED), and Open WebUI
// asks its start reads (config, user, settings, models, the chat list, the chat)
// only once: one that fails leaves the app half drawn for good, or sends it to
// /error ("Backend Required"), a page that never recovers. A start read that
// fails on the network (no answer, not an HTTP error) is asked once more.
//   - No worker keeping the app: at once, on the new network.
//   - A worker keeping the app (offline open on) has already asked twice, at once
//     (oc-sw.js again()), and both asks can fall in the same dead moment between
//     the old network and the new one: a Wi-Fi switch that leaves no connection
//     for a second (ELI-374: /api/config answered Response.error() and the app
//     stopped at /error). A page cannot read the network from a timer, so the
//     read waits for the signal: the next 'online' or network change, then is asked
//     once more. It waits only when the network is gone (navigator.onLine false)
//     or changed while the read was on its way; a read that failed on a network
//     that is up and did not change (the server is down) goes to Open WebUI as ever.
// Only these reads, only GET, and the one ask after the failure each.
(() => {
  const START_READS = [
    /^\/api\/config$/, /^\/api\/version$/, /^\/api\/models$/, /^\/api\/v1\/auths\/$/,
    /^\/api\/v1\/users\/user\/settings$/, /^\/api\/v1\/configs\/banners$/, /^\/api\/v1\/folders\/$/,
    /^\/api\/v1\/chats\/$/, /^\/api\/v1\/chats\/pinned$/, /^\/api\/v1\/chats\/all\/tags$/,
    /^\/api\/v1\/chats\/[\w-]+$/, /^\/api\/v1\/chats\/[\w-]+\/tags$/,
  ];
  const GET = "GET";
  const startRead = (input, init) => {
    const req = input instanceof Request ? input : null;
    const method = (init?.method || req?.method || GET).toUpperCase();
    if (method !== GET) return false;
    const url = new URL(req ? req.url : String(input), location.href);
    return url.origin === location.origin && START_READS.some((r) => r.test(url.pathname));
  };
  // A worker with offline open on keeps the app in this cache; with it off, the
  // worker drops every cache when it starts.
  const KEPT_APP = "oc-shell-v1";   // oc-sw.js SHELL
  const workerRetried = async () => !!navigator.serviceWorker?.controller && !!(await globalThis.caches?.has(KEPT_APP));
  // The network signals: how many have come, and who waits for the next one.
  let signals = 0;
  const waiting = new Set();
  const signal = () => {
    signals += 1;
    for (const release of [...waiting]) release();
  };
  addEventListener("online", signal);
  navigator.connection?.addEventListener?.("change", signal);
  // Resolves on the next network signal; rejects when Open WebUI cancels the read meanwhile.
  const nextSignal = (cancel) => new Promise((resolve, reject) => {
    const done = () => { waiting.delete(done); cancel?.removeEventListener?.("abort", stop); resolve(); };
    const stop = () => { waiting.delete(done); reject(cancel.reason ?? new DOMException("Aborted", "AbortError")); };
    waiting.add(done);
    cancel?.addEventListener?.("abort", stop);
  });
  window.ocFetchLayer((original) => function (input, init) {
    if (!startRead(input, init)) return original.call(this, input, init);
    // A Request's body is used once: the second attempt gets a fresh copy.
    const again = input instanceof Request ? input.clone() : input;
    const cancel = init?.signal || (input instanceof Request ? input.signal : undefined);
    const seen = signals;
    return original.call(this, input, init).catch(async (e) => {
      if (cancel?.aborted) throw e;   // Open WebUI cancelled it
      if (await workerRetried()) {
        // Asked twice at once already: ask again on the next signal, if the network is gone or moved.
        if (signals === seen) {
          if (navigator.onLine !== false) throw e;
          await nextSignal(cancel);
        }
      }
      return original.call(this, again, init);
    });
  });
})();
