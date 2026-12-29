// node --test web/oc-push-gone.test.js: a push service can retire a subscription the browser still holds
// (Chrome keeps listing it, no pushsubscriptionchange). The function then remembers it by fingerprint in the
// user's `gone` state (openclaw_web_push.py). On the next load the page replaces it with a new subscription
// instead of saving the dead one again.
import test from "node:test";
import assert from "node:assert";
import crypto from "node:crypto";
import fs from "node:fs";
import vm from "node:vm";

const SRC = fs.readFileSync(process.env.OC_PUSH || new URL("oc-push.js", import.meta.url), "utf8");
const VAPID = "BAAAAAAA";   // base64url, as the proxy fills it in
const FINGERPRINT_CHARS = 32;   // openclaw_web_push.py
const fingerprint = (e) => crypto.createHash("sha256").update(e).digest("hex").slice(0, FINGERPRINT_CHARS);
const OLD = "https://fcm.example/send/retired", NEW = "https://fcm.example/send/fresh";

const STATE = "web_push:web_push";   // the function's state in the user's settings (ELI-442)

// `state`: what the settings hold under STATE; `legacy`: what 0.6.0 kept in the user valves (null: no record).
const NO_ANSWER = "none";
function page(state, legacy = null, opts = {}) {
  const settings = { ui: { theme: "dark" }, [STATE]: state };
  const local = new Map([["token", "user-token"], ["ocPushUser", "u1"], ["ocPushDevice", "dev1"]]);
  if (opts.cookie) local.delete("token");
  if (opts.dismissed) local.set("ocPushOffer", "dismissed");
  if (opts.previous) local.set("ocPushUser", opts.previous);
  if (opts.wanted) local.set("ocPushWanted", opts.wanted);
  if (opts.never) local.delete("ocPushDevice");
  for (const [k, v] of opts.local || []) local.set(k, v);   // what an earlier load() left on the device
  const writes = [], unsubscribed = [], refused = [];
  let user = "u1", reads = 0, checks = 0;
  async function stateRead() {
    const result = JSON.stringify(opts.cookie ? {account:user, state: settings[STATE]} : settings);
    await opts.onRead?.(++reads, () => { user = "u2"; });
    return new Response(result);
  }
  const keyBytes = Uint8Array.from(Buffer.from(VAPID, "base64url"));
  const subscription = (endpoint) => ({
    endpoint, options: { applicationServerKey: keyBytes.buffer },
    toJSON: () => ({ endpoint, keys: { p256dh: "p", auth: "a" } }),
    unsubscribe: async () => { unsubscribed.push(endpoint); if (current?.endpoint === endpoint) current = null; return true; },
  });
  let current = opts.empty ? null : subscription(OLD), subscribes = 0;
  const reg = {
    pushManager: { getSubscription: async () => current, subscribe: async () => { subscribes += 1; await opts.onSubscribe?.(); return (current = subscription(NEW)); } },
    update: async () => {}, getNotifications: async ({tag} = {}) => (opts.notifications || []).filter(n => !tag || n.tag === tag),
  };
  const fetch = async (url, init = {}) => {
    if (opts.cookie && new Headers(init.headers).has("Authorization")) throw Error("unexpected bearer");
    const u = String(url);
    if (u === "/oc-push-state") {
      if (opts.missing) return new Response("missing", {status:404});
      if (init.headers["x-oc-account"] !== user) return new Response("", {status:403});
      if (!init.body) return stateRead();
    }
    if (u === "/oc-push-state" || u.endsWith("/users/user/settings/update")) {
      const body = JSON.parse(init.body);
      writes.push(body[STATE]);
      Object.assign(settings, body);
      return new Response(JSON.stringify(opts.cookie ? { account:user } : settings));
    }
    if (u.endsWith("/users/user/settings")) return stateRead();
    if (u.endsWith("/valves/user")) return new Response(JSON.stringify(legacy));
    if (u.includes("/valves/user/")) throw new Error("the user valves are not written any more: " + u);
    if (u.endsWith("/sessions/refresh/browser")) return new Response(...opts.renewal);
    if (u.endsWith("/api/v1/auths/")) checks += 1;
    if (u.endsWith("/api/v1/auths/") && opts.authStatus === NO_ANSWER) throw new TypeError("Failed to fetch");
    if (u.endsWith("/api/v1/auths/") && opts.authStatus) {
      refused.push(new Response("{}", {status:opts.authStatus}));
      return refused.at(-1);
    }
    if (u.endsWith("/api/v1/auths/")) return new Response(JSON.stringify({ id: user }));
    return new Response("{}");
  };
  const element = () => ({
    style: {}, dataset: {}, children: [], setAttribute() {}, addEventListener() {}, appendChild(c) { return c; },
    prepend() {}, remove() {}, querySelector: () => null, querySelectorAll: () => [], closest: () => null,
  });
  const markers = new Set(opts.markers), channels = {}, redraws = [];
  const sandbox = {
    navigator: {
      userAgent: "Mozilla/5.0 (Linux; Android 14) Chrome/140", onLine: true, maxTouchPoints: 5,
      serviceWorker: {
        register: async () => reg, ready: Promise.resolve(reg), getRegistration: async () => reg,
        addEventListener() {}, startMessages() {}, controller: null,
      },
    },
    PushManager: class {}, Notification: { permission: "granted", requestPermission: async () => "granted" },
    matchMedia: () => ({ matches: false }),
    localStorage: { getItem: (k) => local.get(k) ?? null, setItem: (k, v) => local.set(k, v), removeItem: (k) => local.delete(k) },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    document: {
      documentElement: {}, body: { appendChild: (c) => c, children: [] }, visibilityState: "visible", createElement: element,
      addEventListener() {}, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
    },
    history: { state: null, pushState() {}, replaceState() {} },
    location: { pathname: "/", search: "", hash: "", origin: "https://chat.example", href: "https://chat.example/" },
    fetch, caches: { has: async (name) => !!opts.switchedOff && name === "oc-switched-off", open: async name => name === "oc-push-signed-out" ? { keys: async () => [...markers], put: async k => markers.add(k), delete: async k => markers.delete(k) } : ({ keys: async () => [], match: async () => undefined, put: async () => {}, delete: async () => false }) },
    MutationObserver: class {
      constructor(f) { this.f = f; }
      observe(what) { if (what === sandbox.document.documentElement) redraws.push(this.f); }
      disconnect() {}
    },
    WebSocket: class {}, addEventListener() {},
    BroadcastChannel: class { constructor(name) { channels[name] = this; } postMessage() {} },
    setTimeout: (f, ms) => { const t = setTimeout(f, ms); t.unref(); return t; }, clearTimeout,
    URL, URLSearchParams, Headers, Request: class {}, Response, crypto: globalThis.crypto, TextEncoder,
    atob, queueMicrotask, console,
  };
  const box = element(), shown = new Map();
  let bell;
  if (opts.cookie) {
    sandbox.location.pathname = "/c/12345678";
    sandbox.Notification.permission = opts.permission || "granted";
    box.getClientRects = () => [{}];
    box.insertBefore = (b) => { bell = box.firstElementChild = b; b.remove = () => { bell = null; }; b.parentElement = box; };
    sandbox.document.getElementById = (id) => id === "oc-push-bell" ? bell : shown.get(id) || null;
    sandbox.document.body.appendChild = (c) => { shown.set(c.id, c); c.remove = () => { shown.delete(c.id); }; return c; };
    sandbox.document.querySelector = (sel) => sel.startsWith("nav ") ? box : null;
    sandbox.document.createElement = () => {
      const parts = { svg: element(), span: element() };
      const made = {...element(), firstChild: parts.svg, querySelector: (sel) => parts[sel] || element(), offsetWidth: 0, offsetHeight: 0};
      made.append = (t) => { made.textContent = (made.textContent || "") + t; };
      made.appendChild = (c) => { made.children.push(c); return c; };
      return made;
    };
    sandbox.getComputedStyle = () => ({ direction: "ltr" });
    sandbox.requestAnimationFrame = () => {};
    Object.assign(sandbox, { innerWidth: 400, innerHeight: 800, removeEventListener() {} });
    sandbox.document.documentElement.classList = { contains: () => false };
    box.getBoundingClientRect = () => ({ left: 0, right: 0, top: 0, bottom: 0 });
  }
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(SRC.replaceAll("__VAPID_PUBLIC_KEY__", VAPID).replaceAll("__FUNCTION_ID__", "web_push"), sandbox);
  return { sandbox, redraw: () => redraws.forEach((f) => f([])), markers, refused, hear: (data) => channels["webui-session"].onmessage({ data }), get bell() { return bell; }, shown, local, writes, unsubscribed, get subscribes() { return subscribes; }, get checks() { return checks; } };
}

const saved = (writes) => JSON.parse(writes.at(-1)?.subscriptions || "[]").map((s) => s.endpoint);

test("a subscription the push service retired is replaced, not saved again", async () => {
  const p = page({ subscriptions: "[]", gone: JSON.stringify([fingerprint(OLD)]) });
  assert.equal(await p.sandbox.ocPushReady, "saved");
  assert.deepEqual(p.unsubscribed, [OLD]);
  assert.deepEqual(saved(p.writes), [NEW]);
});

test("a live subscription is kept as it is", async () => {
  const p = page({ subscriptions: "[]", gone: JSON.stringify([fingerprint("https://fcm.example/send/other")]) });
  assert.equal(await p.sandbox.ocPushReady, "saved");
  assert.deepEqual(p.unsubscribed, []);
  assert.deepEqual(saved(p.writes), [OLD]);
});

test("at most one replacement per load: a new subscription also gone waits for the next load", async () => {
  const p = page({ subscriptions: "[]", gone: JSON.stringify([fingerprint(OLD), fingerprint(NEW)]) });
  assert.equal(await p.sandbox.ocPushReady, "gone");
  assert.equal(p.subscribes, 1);
  assert.deepEqual(p.unsubscribed, [OLD]);
  assert.deepEqual(saved(p.writes), [], "neither dead one saved");
});

test("the state of 0.6.0 (user valves, nothing under the new key yet) is read, and the write carries it over", async () => {
  const p = page(undefined, { subscriptions: "[]", mutes: "{\"c9\":0}", gone: JSON.stringify([fingerprint(OLD)]) });
  assert.equal(await p.sandbox.ocPushReady, "saved");
  assert.deepEqual(p.unsubscribed, [OLD], "the old valves' gone list is honoured");
  assert.deepEqual(saved(p.writes), [NEW]);
  assert.equal(p.writes.at(-1).mutes, "{\"c9\":0}", "a field only the old valves had is carried over");
});

test("cookie session: no devices still mounts a bell, without subscribing or prompting", async () => {
  const p = page({ subscriptions: "[]" }, null, { cookie: true, empty: true, permission: "default" });
  assert.equal(await p.sandbox.ocPushReady, "no-permission");
  await new Promise(setImmediate);
  assert.equal(p.bell?.id, "oc-push-bell");
  assert.equal(p.subscribes, 0);
  assert.equal(p.writes.length, 0);
});

test("cookie session: a retired endpoint needs a deliberate tap and is replaced once", async () => {
  const p = page({ subscriptions: "[]", gone: JSON.stringify([fingerprint(OLD)]) }, null, { cookie: true });
  await p.sandbox.ocPushReady;
  await new Promise(setImmediate);
  assert.equal(p.subscribes, 0);
  assert.equal(p.writes.length, 0);
  await Promise.all([p.bell.onclick({stopPropagation() {}}), p.bell.onclick({stopPropagation() {}})]);
  assert.equal(p.subscribes, 1);
  assert.deepEqual(saved(p.writes), [NEW]);
});

test("cookie session: dismissed and permission granted does not re-enrol on reload", async () => {
  const p = page({ subscriptions: "[]" }, null, { cookie: true, dismissed: true, empty: true });
  await p.sandbox.ocPushReady;
  await new Promise(setImmediate);
  assert.ok(p.bell);
  assert.equal(p.subscribes, 0);
  assert.equal(p.writes.length, 0);
});

test("cookie session: blocked notifications do not touch a subscription", async () => {
  const p = page({ subscriptions: "[]" }, null, { cookie: true, permission: "denied" });
  await p.sandbox.ocPushReady;
  await new Promise(setImmediate);
  let prompts = 0;
  p.sandbox.Notification.requestPermission = () => { prompts++; };
  await p.bell.onclick({stopPropagation() {}});
  assert.equal(prompts, 0);
  assert.equal(p.subscribes, 0);
  assert.equal(p.writes.length, 0);
  assert.deepEqual(p.unsubscribed, []);
});

test("cookie account changes during enable: never send A's settings to B", async () => {
  const p = page({subscriptions:"[]", mutes:'{"a":0}'}, null, {
    cookie:true, onRead(n, swap) { if (n === 2) swap(); },
  });
  await p.sandbox.ocPushReady;
  await new Promise(setImmediate);
  await p.bell.onclick({stopPropagation() {}});
  assert.equal(p.writes.length, 0);
  assert.notEqual(p.sandbox.ocPushState, "saved");
});

test("a settings read that completes after logout cannot restore the bell", async () => {
  let release;
  const p = page({subscriptions:"[]"}, null, {
    cookie:true, onRead() { return new Promise(resolve => { release = resolve; }); },
  });
  await p.sandbox.ocPushReady;
  await new Promise(setImmediate);
  await p.sandbox.fetch("/api/v1/auths/signout", {method:"POST"});
  release();
  await new Promise(setImmediate);
  assert.ok(!p.bell);
});

test("cookie login removes the old account subscription even without an enable click", async () => {
  const p = page({subscriptions:"[]"}, null, {cookie:true, previous:"u2"});
  await p.sandbox.ocPushReady;
  assert.deepEqual(p.unsubscribed, [OLD]);
  assert.equal(p.subscribes, 0);
  assert.equal(p.writes.length, 0);
});

test("no binding route: no fallback to a direct cookie write", async () => {
  const p = page({subscriptions:"[]"}, null, {cookie:true, missing:true});
  await p.sandbox.ocPushReady;
  await new Promise(setImmediate);
  assert.ok(!p.bell);
  assert.equal(p.writes.length, 0);
  assert.equal(p.subscribes, 0);
});

test("a page signing out closes visible notifications and revokes without writing settings", async () => {
  let closed = 0;
  const p = page({subscriptions:"[]"}, null, {cookie:true, notifications:[{tag:"chat-other", close(){closed++;}}]});
  await p.sandbox.ocPushReady;
  await new Promise(setImmediate);
  closed = 0;
  await p.sandbox.fetch("/api/v1/auths/signout", {method:"POST"});
  await new Promise(setImmediate);
  assert.deepEqual(p.unsubscribed,[OLD]);
  assert.equal(closed,1);
  assert.equal(p.writes.length,0);
  assert.equal(p.sandbox.ocPushState,"no-token");
});

test("a subscribe that finishes after logout is revoked and never saved", async () => {
  let release;
  const p = page({subscriptions:"[]"}, null, {cookie:true,empty:true,onSubscribe:()=>new Promise(r=>{release=r;})});
  await p.sandbox.ocPushReady;
  await new Promise(setImmediate);
  const pending = p.bell.onclick({stopPropagation() {}});
  await new Promise(setImmediate);
  await p.sandbox.fetch("/api/v1/auths/signout",{method:"POST"});
  release();
  await pending;
  assert.deepEqual(p.unsubscribed,[NEW]);
  assert.equal(p.writes.length,0);
  assert.equal(p.sandbox.ocPushState,"no-token");
});

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(setImmediate); };
// A result is waited for, not a number of turns: a slow machine needs more of them. For what must NOT happen: until the
// login check was asked, then settle().
const RESULT_MS = 10000;
async function until(what, is) {
  const end = Date.now() + RESULT_MS;
  while (!is()) {
    assert.ok(Date.now() < end, "never: " + what);
    await new Promise(setImmediate);
  }
}

test("one refused login check is never a sign-out: the address stays (ELI-713)", async () => {
  for (const authStatus of [401, 503]) {
    const p = page({}, null, { cookie:true, authStatus });
    await p.sandbox.ocPushReady;
    await settle();
    assert.deepEqual(p.unsubscribed, []);
    assert.equal(p.markers.size, 0);
    assert.equal(p.writes.length, 0);
  }
});

test("a refused answer is read to its end: unread it stays an open request of the page", async () => {
  const p = page({}, null, { cookie:true, authStatus:401 });
  await p.sandbox.ocPushReady;
  await until("a refused check", () => p.refused.length);
  assert.ok(p.refused.every((r) => r.bodyUsed));
});

const RENEW = "/api/v1/auths/sessions/refresh/browser";
for (const [name, renewal, authStatus, ended] of [
  ["refused, and the login check too", ["", {status:401}], 401, true],
  ["no session any more, and the login check refused", ["null"], 401, true],
  ["refused, but the login check answers", ["", {status:401}], 0, false],
  ["too many requests", ["", {status:429}], 401, false],
  ["the server down", ["", {status:503}], 401, false],
  ["renewed", ['{"expires_at":1}'], 0, false],
  ["answered, and the login check gets a server error", ['{"expires_at":1}'], 503, false],
  ["answered, and the login check gets no answer", ['{"expires_at":1}'], NO_ANSWER, false],
  ["refused, and the login check gets no answer", ["", {status:401}], NO_ANSWER, false],
  ["the browser's proof asked for", ["{}", {status:428}], 401, false],
]) {
  test("the renewal " + name + ": " + (ended ? "signed out, the address goes" : "the address stays"), async () => {
    const p = page({}, null, { cookie:true, authStatus, renewal });
    await p.sandbox.ocPushReady;
    const before = p.checks, answer = renewal[1]?.status ?? 200;
    await p.sandbox.fetch(RENEW, {method:"POST"});
    if (ended) await until("the address goes", () => p.unsubscribed.length && p.markers.size);
    else if (answer === 200 || answer === 401) await until("the login check", () => p.checks > before);
    await settle();
    assert.deepEqual(p.unsubscribed, ended ? [OLD] : []);
    assert.equal(p.markers.size, ended ? 1 : 0);
  });
}

test("a lost address is made again without a tap for the account that wanted it", async () => {
  for (const [state, empty] of [[{subscriptions:"[]"}, true], [{subscriptions:"[]"}, false],
    [{subscriptions:"[]", gone: JSON.stringify([fingerprint(OLD)])}, false]]) {
    const p = page(state, null, {cookie:true, empty, wanted:"u1"});
    assert.equal(await p.sandbox.ocPushReady, "saved");
    assert.deepEqual(saved(p.writes), [empty || state.gone ? NEW : OLD]);
  }
});

test("on here and on the server: nothing is written", async () => {
  const p = page({subscriptions: JSON.stringify([{endpoint:OLD}])}, null, {cookie:true, wanted:"u1"});
  assert.equal(await p.sandbox.ocPushReady, "kept");
  assert.equal(p.writes.length, 0);
  assert.equal(p.subscribes, 0);
});

test("a device that was on before the wish was kept is wanted from its next chat on", async () => {
  const p = page({subscriptions: JSON.stringify([{endpoint:OLD}])}, null, {cookie:true});
  assert.equal(await p.sandbox.ocPushReady, "needs-enable");
  await until("wanted", () => p.sandbox.localStorage.getItem("ocPushWanted") === "u1");
});

test("not made again: never turned on, another account's wish, the browser's permission taken back, OFFLINE switched off", async () => {
  for (const opts of [{}, {wanted:"u2"}, {wanted:"u1", permission:"denied"}, {wanted:"u1", permission:"default"}, {wanted:"u1", switchedOff:true}]) {
    const p = page({subscriptions:"[]"}, null, {cookie:true, empty:true, ...opts});
    await p.sandbox.ocPushReady;
    await settle();
    assert.equal(p.subscribes, 0);
    assert.equal(p.writes.length, 0);
    if (opts.permission) assert.equal(p.sandbox.localStorage.getItem("ocPushWanted"), "");   // allowed again later: asked
  }
});

test("refused at load, then Open WebUI renews the login: the address is looked after without another load", async () => {
  const opts = {cookie:true, empty:true, wanted:"u1", authStatus:401, renewal:['{"expires_at":1}']};
  const p = page({subscriptions:"[]"}, null, opts);
  assert.equal(await p.sandbox.ocPushReady, "no-token");
  assert.equal(p.subscribes, 0);
  opts.authStatus = 0;
  await p.sandbox.fetch(RENEW, {method:"POST"});
  await until("saved", () => p.sandbox.ocPushState === "saved");
  assert.deepEqual(saved(p.writes), [NEW]);
});

test("signed in on the form: the same person stays on, another account ends it, no answer changes nothing", async () => {
  for (const [authStatus, owner, state, address] of [[0, "u1", "kept", []], [0, "u2", "needs-enable", [OLD]], [503, "u2", "no-token", []]]) {
    const opts = {cookie:true, wanted:owner, previous:owner, authStatus:401};
    const p = page({subscriptions: JSON.stringify([{endpoint:OLD}])}, null, opts);
    await p.sandbox.ocPushReady;
    opts.authStatus = authStatus;
    const before = p.checks;
    p.hear("login");
    await until("the login check", () => p.checks > before);
    await until(state, () => p.sandbox.ocPushState === state);
    await settle();
    assert.deepEqual(p.unsubscribed, address);
    assert.equal(p.subscribes, 0);
  }
});

test("signed in again as the same person: the state is never lost, whatever the check answers", async () => {
  for (const authStatus of [0, 401, 503, NO_ANSWER]) {
    const opts = {cookie:true, wanted:"u1"};
    const p = page({subscriptions: JSON.stringify([{endpoint:OLD}])}, null, opts);
    assert.equal(await p.sandbox.ocPushReady, "kept");
    await until("the page's first reads, the bell after them", () => p.bell);
    const seen = [];
    let state = p.sandbox.ocPushState;
    Object.defineProperty(p.sandbox, "ocPushState", { get: () => state, set: (v) => { seen.push(v); state = v; } });
    opts.authStatus = authStatus;
    const before = p.checks;
    p.hear("login");
    await until("the login check", () => p.checks > before);
    await settle();
    assert.deepEqual(seen, []);
    assert.deepEqual(p.unsubscribed, []);
  }
});

test("Open WebUI's \"logout\" message alone changes nothing: it asks for a new sign-in with a valid session too", async () => {
  const opts = {cookie:true, wanted:"u1"};
  const p = page({subscriptions: JSON.stringify([{endpoint:OLD}])}, null, opts);
  await p.sandbox.ocPushReady;
  opts.authStatus = 401;
  p.hear("logout");
  await settle();
  assert.deepEqual(p.unsubscribed, []);
});

test("signed out by the service worker alone, signed in again: not turned on by itself", async () => {
  const p = page({subscriptions:"[]"}, null, {cookie:true, empty:true, wanted:"u1", markers:["/logout/x"]});
  assert.equal(await p.sandbox.ocPushReady, "needs-enable");
  assert.equal(p.subscribes, 0);
});

test("a sign-out ends the wish", async () => {
  const p = page({subscriptions: JSON.stringify([{endpoint:OLD}])}, null, {cookie:true, wanted:"u1"});
  await p.sandbox.ocPushReady;
  await p.sandbox.fetch("/api/v1/auths/signout", {method:"POST"});
  assert.deepEqual(p.unsubscribed, [OLD]);
  assert.equal(p.sandbox.localStorage.getItem("ocPushWanted"), "");
});

// Real push handler, same fake CacheStorage as the page. A late push must
// neither display a notification nor forward its payload to the new account.
async function latePush(caches) {
  const listeners = {}, delivered = [];
  const self = {
    navigator: { userAgent: "Chrome", maxTouchPoints: 0 },
    location: {origin:"https://chat.example"},
    clients: {matchAll: async () => [{ postMessage: () => delivered.push("page") }]},
    registration: {getNotifications: async () => [], showNotification: async () => delivered.push("shown")},
    addEventListener: (name, handler) => { listeners[name] = handler; },
  };
  vm.runInNewContext(fs.readFileSync(new URL("oc-sw.js", import.meta.url), "utf8"), {self, caches, URL, Response, AbortSignal, setTimeout, clearTimeout});
  let work;
  listeners.push({data:{json:()=>({chat_id:"other",icon:"/fake.png"})},waitUntil:p=>{work=p;}});
  await work;
  return delivered;
}

for (const empty of [false, true]) {
  test("direct cookie A to B: revoke all before B opts in, subscription missing=" + empty, async () => {
    let closed = 0;
    const p = page({subscriptions:"[]"}, null, {cookie:true, previous:"u2", empty,
      notifications:[{tag:"chat-other", close(){closed++;}}]});
    await p.sandbox.ocPushReady;
    await new Promise(setImmediate);
    assert.equal(closed, 1);
    assert.deepEqual(p.unsubscribed, empty ? [] : [OLD]);
    assert.equal(p.markers.size, 1);
    assert.equal(p.subscribes, 0);
    assert.equal(p.writes.length, 0);
    assert.deepEqual(await latePush(p.sandbox.caches), []);
    await p.bell.onclick({stopPropagation() {}});
    assert.equal(p.sandbox.ocPushState, "saved");
    assert.equal(p.sandbox.localStorage.getItem("ocPushUser"), "u1");
    assert.equal(p.subscribes, 1);
    assert.deepEqual(saved(p.writes), [NEW]);
    assert.equal(p.markers.size, 0);
  });
}

// --- Off on this device: what the page shows (ELI-713). A load after a load keeps what the device kept (localStorage).
const BAR = "oc-push-offer", MENU = "oc-push-mute-menu";
const LISTED = {subscriptions: JSON.stringify([{endpoint:OLD}])}, ELSEWHERE = {subscriptions: JSON.stringify([{endpoint:"https://fcm.example/send/pc"}])};
const NONE = {subscriptions:"[]"};
async function load(state, opts = {}, before = null) {
  const p = page(state, null, {cookie:true, ...opts, local: [...(before?.local || []), ...Object.entries(opts.set || {})]});
  await p.sandbox.ocPushReady;
  await until("the bell: drawn after this device was looked up and offered, if it is", () => p.bell);
  p.bar = () => p.shown.get(BAR) || null;
  p.close = () => p.bar().children.at(-1).onclick();
  p.tap = async () => { p.bell.getBoundingClientRect = () => ({left:0, right:0, top:0, bottom:0}); await p.bell.onclick({stopPropagation() {}}); };
  p.says = () => [p.bell.dataset.off, p.bell.querySelector("span").textContent, p.bell.title, p.bell.querySelector("svg").innerHTML.includes("M3.5 3.5l17 17")];
  return p;
}
const ON = ["", "", "Notifications on", false], OFF = ["off", "Off", "Notifications are off on this device", false];
const BLOCKED = ["blocked", "Off", "Notifications are blocked on this device", false];

test("closed with ×, then the address is lost: offered again; closed on that loss it stays closed, the next loss is a new one", async () => {
  for (const lost of [{empty:true}, {}]) {   // the browser has none, or still holds the dead one
    const on = await load(LISTED, {set: {ocPushOffer:"dismissed", ocPushOfferAgain:"dismissed"}});
    assert.equal(on.bar(), null);
    assert.deepEqual(on.says(), ON);
    const first = await load(NONE, {...lost, set: {ocPushWanted:""}}, on);
    assert.ok(first.bar(), "a loss is a new reason");
    first.close();
    const again = await load(NONE, lost, first);
    assert.equal(again.bar(), null, "closed on this loss");
    assert.deepEqual(again.says(), OFF);
    await again.tap();
    await until("on", () => again.bell.dataset.off === "");
    assert.deepEqual(saved(again.writes), [lost.empty ? NEW : OLD]);
    assert.deepEqual(again.says(), ON);
  }
});

test("the next lost address is offered again after an ×", async () => {
  const closed = await load(NONE, {empty:true, set: {ocPushAddress: fingerprint("https://fcm.example/send/first"), ocPushOffer: fingerprint("https://fcm.example/send/first")}});
  assert.equal(closed.bar(), null);
  const next = await load(NONE, {empty:true, set: {ocPushAddress: fingerprint(OLD)}}, closed);
  assert.ok(next.bar());
});

test("lost before the address was kept, both offers closed: offered once more, and then the × holds", async () => {
  const p = await load(NONE, {empty:true, set: {ocPushOffer:"dismissed", ocPushOfferAgain:"dismissed"}});
  assert.ok(p.bar());
  p.close();
  assert.equal((await load(NONE, {empty:true}, p)).bar(), null);
});

test("never on here and closed: stays closed, the bell says off", async () => {
  const p = await load(NONE, {empty:true, never:true, permission:"default"});
  assert.ok(p.bar());
  p.close();
  const next = await load(NONE, {empty:true, never:true, permission:"default"}, p);
  assert.equal(next.bar(), null);
  assert.deepEqual(next.says(), OFF);
});

test("a muted chat and a device that is off do not look the same", async () => {
  const muted = await load({...LISTED, mutes:'{"12345678":0}'});
  assert.deepEqual(muted.says(), ["", "", "Muted", true]);
  const off = await load({...NONE, mutes:'{"12345678":0}'}, {empty:true});
  assert.deepEqual(off.says(), OFF);
  assert.equal(off.bell.style.color, "", "as Open WebUI's own icons: off may be what the person wants");
});

test("tapped on, the bell stays in its place while the page reads again, also when Open WebUI redraws", async () => {
  let gone = 0;
  let p;
  p = await load(NONE, {empty:true, onRead: async () => {
    if (!p?.bell) return;   // the load itself
    p.redraw();
    await new Promise(setImmediate);
    if (!p.bell) gone++;
  }});
  const { bell } = p;
  await bell.onclick({stopPropagation() {}});
  assert.equal(gone, 0);
  assert.equal(p.bell, bell);
  assert.deepEqual(p.says(), ON);
});

test("another device of the account is on, this one is not: the bell says off, its menu turns this one on", async () => {
  const p = await load(ELSEWHERE, {empty:true});
  assert.deepEqual(p.says(), OFF);
  await p.tap();
  await until("the menu", () => p.shown.get(MENU));
  const [enable] = p.shown.get(MENU).children;
  assert.equal(enable.textContent, "Enable notifications on this device");
  await enable.onclick();
  await until("on", () => p.bell.dataset.off === "");
  assert.deepEqual(saved(p.writes), ["https://fcm.example/send/pc", NEW]);
});

test("blocked by the browser: said without a tap; closed, the bell keeps the sign and a tap says it again", async () => {
  const p = await load(NONE, {permission:"denied"});
  assert.match(p.bar().children[0].textContent, /blocked.*browser settings/);
  assert.equal(p.bar().children[0].dir, "auto", "its full stop stays at its end on a right-to-left page");
  p.close();
  const next = await load(NONE, {permission:"denied"}, p);
  assert.equal(next.bar(), null);
  assert.deepEqual(next.says(), BLOCKED);
  assert.ok(next.bell.style.color, "the stronger sign is for blocked alone");
  await next.tap();
  assert.match(next.bar().children[0].textContent, /blocked.*browser settings/);
  assert.equal(next.subscribes, 0);
  const allowed = await load(NONE, {empty:true}, next);
  assert.equal(allowed.bar().children[0].textContent, "Enable notifications");
  allowed.close();
  assert.ok((await load(NONE, {permission:"denied"}, allowed)).bar(), "blocked once more is new");
});

// --- Registering again by itself fails (ELI-713): the person is told as for any lost address.
const FAILS = { cookie:true, wanted:"u1", empty:true, onSubscribe: () => { throw new Error("push service error"); } };

test("made again by itself, but that fails: offered once for this loss, one try per load, the × holds", async () => {
  const lost = {set: {ocPushAddress: fingerprint(OLD)}};
  const p = await load(NONE, {...FAILS, ...lost});
  assert.match(p.sandbox.ocPushState, /^error:/);
  assert.ok(p.bar(), "offered");
  assert.deepEqual(p.says(), OFF);
  assert.equal(p.subscribes, 1);
  assert.ok((await load(NONE, FAILS, p)).bar(), "not closed: still offered on the next load");
  p.close();
  const next = await load(NONE, FAILS, p);
  assert.equal(next.bar(), null, "closed on this loss");
  assert.equal(next.subscribes, 1, "still tried again by itself, once");
  const other = await load(NONE, {...FAILS, set: {ocPushAddress: fingerprint(NEW)}}, next);
  assert.ok(other.bar(), "the next loss");
});

test("the new address is refused too: offered, and the × holds", async () => {
  const dead = {subscriptions:"[]", gone: JSON.stringify([fingerprint(OLD), fingerprint(NEW)])};
  const p = await load(dead, {wanted:"u1", set: {ocPushAddress: fingerprint(OLD)}});
  assert.equal(p.sandbox.ocPushState, "gone");
  assert.ok(p.bar());
  p.close();
  assert.equal((await load(dead, {wanted:"u1"}, p)).bar(), null);
});

test("a try that did not get as far as the address is no loss: nothing is offered", async () => {
  for (const opts of [{cookie:true, wanted:"u1", onRead: () => { throw new Error("no network"); }}, {onRead: () => { throw new Error("no network"); }}]) {
    const bars = [];
    const p = page(LISTED, null, opts);
    p.sandbox.document.body.appendChild = (c) => { bars.push(c.id); return c; };
    assert.match(await p.sandbox.ocPushReady, /^error:/);
    await settle();
    assert.ok(!bars.includes(BAR));
  }
});

// Every bar the page put up, also one taken down at once.
function watched(state, opts) {
  const bars = [], p = page(state, null, opts), add = p.sandbox.document.body.appendChild;
  p.sandbox.document.body.appendChild = (c) => { bars.push(c.id); return add(c); };
  return { p, bars };
}

test("made again by itself, and the browser never answers: the bell is there and says off, and no bar", async () => {
  const { p, bars } = watched(NONE, {...FAILS, onSubscribe: () => new Promise(() => {})});
  await until("the bell", () => p.bell);
  await settle();
  assert.equal(p.bell.dataset.off, "off");
  assert.equal(p.subscribes, 1);
  assert.deepEqual(bars, []);
});

test("no bar flashes while the first try is running: none if it works, one after it failed", async () => {
  for (const works of [true, false]) {
    let answer;
    const { p, bars } = watched(NONE, {...FAILS, onSubscribe: () => new Promise((ok, no) => { answer = works ? ok : () => no(new Error("push service error")); })});
    await until("the bell, with the try on its way", () => p.bell && answer);
    await settle();
    assert.deepEqual(bars, []);
    assert.equal(p.bell.dataset.off, "off");
    answer();
    await p.sandbox.ocPushReady;
    await settle();
    assert.deepEqual(bars, works ? [] : [BAR]);
    assert.equal(p.bell.dataset.off, works ? "" : "off");
  }
});

test("the first try waits, a tap turns it on, then the first try fails: on is on, no bar and no error", async () => {
  let fail, tries = 0;
  const { p, bars } = watched(NONE, {...FAILS, onSubscribe: () => (tries++ ? undefined
    : new Promise((ok, no) => { fail = () => no(new Error("push service error")); }))});
  await until("the first try on its way", () => p.bell && fail);
  await p.sandbox.ocPushEnable();
  await settle();
  assert.equal(p.bell.dataset.off, "", "on after the tap");
  fail();
  await p.sandbox.ocPushReady;
  await settle();
  assert.deepEqual(bars.filter((x) => x === BAR), []);
  assert.equal(p.bell.dataset.off, "");
  assert.doesNotMatch(p.sandbox.ocPushState || "", /^error:/);
});
