// node --test web/oc-push-updating.test.js: the "Updating…" pill of a chat opened from the kept copy (ELI-561),
// in a sandbox page with a hand-driven clock. A chat answered from the kept copy (x-oc-kept) is "updating" until
// Open WebUI reads the network's copy. Open WebUI 0.13.5 does not always ask again (a fast switch between two
// chats cuts the read), so the mark ends by itself: on leaving the chat, and at a hard stop.
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import vm from "node:vm";

const PUSH = process.env.OC_PUSH || new URL("oc-push.js", import.meta.url);
const A = "11111111-2222-4333-8444-555555555555", B = "66666666-7777-4888-9999-aaaaaaaaaaaa";
const HARD_STOP_MS = Number(process.env.OC_HARD_STOP_MS || 8000);
const UNLOAD_GRACE_MS = 2000;   // the box opens again when a reload did not unload the page (the sandbox's never does)

// `reloaded`: this page load is the reload the hard stop (or the worker's fresh copy) asked for. `search`: the URL's query.
const TOO_EARLY = 425;   // a send on a kept copy: nothing is wrong with it, only with the moment
const NOW_MS = 1_800_000_000_000;

// `store`: a sessionStorage that outlives this page (the next load of the tab gets it); `clock`: {ms}, the page's Date.now().
function page(startAt, { reloaded = false, search = "", token = "", store: kept, clock = { ms: NOW_MS } } = {}) {
  let bodies = null;
  const timers = [], asked = [];   // asked: the headers of each fetch the page script passed on
  let now = 0;
  const pills = new Map();
  const reloads = [], store = kept || new Map();
  if (reloaded) store.set("ocReloadedForFreshChat", startAt);
  const element = () => {
    const el = {
      style: {}, dataset: {}, children: [], setAttribute() {}, addEventListener() {}, appendChild(c) { return c; }, click() {},
      prepend() {}, querySelector: () => null, querySelectorAll: () => [], closest: () => null,
      remove() { if (el.id && pills.get(el.id) === el) pills.delete(el.id); },
    };
    return el;
  };
  const body = { children: [], appendChild(c) { if (c.id) pills.set(c.id, c); return c; } };
  const reg = { pushManager: { getSubscription: async () => null }, update: async () => {}, getNotifications: async () => [] };
  const listeners = {}, swListeners = [], docListeners = {};
  // A socket as Open WebUI's: the page script counts it up once the server speaks.
  class FakeSocket { constructor() { this.on = {}; sockets.push(this); } addEventListener(t, f) { this.on[t] = f; } }
  const sockets = [];
  const location = { pathname: "/c/" + startAt, search, hash: "", href: "https://chat.example/c/" + startAt, origin: "https://chat.example",
    reload() { reloads.push(location.pathname); }, replace(u) { reloads.push("replace " + u); } };
  const history = { state: null, pushState(_s, _t, u) { location.pathname = u; },
    replaceState(_s, _t, u) { const x = new URL(u, "https://chat.example"); location.pathname = x.pathname; location.search = x.search; } };
  const sandbox = {
    navigator: { userAgent: "Mozilla/5.0 (Linux; Android 14) Chrome/140", onLine: true, connection: { addEventListener() {} },
      serviceWorker: { controller: null, register: async () => reg, ready: Promise.resolve(reg), getRegistration: async () => reg, addEventListener: (t, f) => { if (t === "message") swListeners.push(f); }, startMessages() {} } },
    PushManager: class {}, Notification: { permission: "default", requestPermission: async () => "default" },
    caches: { has: async () => false, open: async () => ({ match: async () => undefined, put: async () => {}, delete: async () => false }) },
    document: { documentElement: {}, body, head: { appendChild() {} }, visibilityState: "visible", createElement: element, addEventListener: (t, f) => { (docListeners[t] ||= []).push(f); },
      getElementById: (id) => pills.get(id) || null, querySelector: () => null, querySelectorAll: () => [] },
    matchMedia: () => ({ matches: false }),
    localStorage: { getItem: (k) => (k === "token" && token ? token : null), setItem() {}, removeItem() {} },
    sessionStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) },
    history, location, MutationObserver: class { observe() {} disconnect() {} }, WebSocket: FakeSocket,
    fetch: async (_input, init) => { if (init?.body) bodies?.push(init.body); asked.push(init?.headers instanceof Headers ? init.headers : new Headers(init?.headers)); 
      // "auto": the worker's rule: the kept copy for an open read (x-oc-open), the network's for any other.
      if (sandbox.__auto) return new Response("{}", { status: 200, headers: asked.at(-1).has("x-oc-open") ? { "x-oc-kept": "1" } : {} });
      const a = sandbox.__answer; return a instanceof Response && Object.keys(a).length === 0 ? a.clone() : a ?? new Response("{}"); },   // each its own: the page also asks on its own
    addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); },
    setTimeout: (f, ms) => { const t = { f, at: now + (ms || 0) }; timers.push(t); return t; },
    clearTimeout: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
    Date: class extends Date { static now() { return clock.ms; } },
    AbortSignal, URL, URLSearchParams, Headers, Request: class {}, Response, ReadableStream, crypto: globalThis.crypto, TextEncoder, atob, queueMicrotask, console,
  };
  sandbox.window = sandbox;
  vm.runInNewContext(fs.readFileSync(PUSH, "utf8").replaceAll("__VAPID_PUBLIC_KEY__", token ? "test-vapid-public-key" : "").replaceAll("__FUNCTION_ID__", "web_push"), sandbox);
  const settle = () => new Promise((r) => setImmediate(r));
  return {
    sandbox, pills, reloads, settle, store, docListeners,
    // The page's own account check at its start is answered: it takes no answer meant for a read, and is in no count.
    async opened() { for (let n = -1; n !== asked.length;) { n = asked.length; await settle(); } },
    event(type) { for (const fn of listeners[type] || []) fn({}); },
    // From now on the bodies the page script passes on go into `list`.
    passed(list) { bodies = list; },
    // Open WebUI reads the chat: the worker answers `from` ("kept" with the marker, else the network's).
    async read(id, from) {
      sandbox.__auto = from === "auto";
      sandbox.__answer = from === "kept"
        ? new Response("{}", { status: 200, headers: { "x-oc-kept": "1" } }) : new Response("{}", { status: 200 });
      return sandbox.fetch("https://chat.example/api/v1/chats/" + id);
    },
    // A read that has not been answered yet (a slow network): resolves when `release()` is called.
    hold(id) {
      let release;
      sandbox.__answer = new Promise((ok) => { release = () => ok(new Response("{}", { status: 200 })); });
      const read = sandbox.fetch("https://chat.example/api/v1/chats/" + id);
      return { read, release };
    },
    // A read whose headers are in and whose body is still downloading: Open WebUI has the response, json() is pending.
    bodyHeld(id, init) {
      const waiting = [];   // the page's own reads can get this answer too
      const res = new Response("{}", { status: 200 });
      res.json = () => new Promise((ok) => { waiting.push(ok); });
      sandbox.__answer = res;
      const read = sandbox.fetch("https://chat.example/api/v1/chats/" + id, init);
      return { read, release: () => { for (const ok of waiting) ok({}); } };
    },
    // Open WebUI's socket is up (the server spoke).
    socketUp() { const s = new sandbox.WebSocket("wss://chat.example/ws/socket.io/?EIO=4"); s.on.message?.({}); },
    go(id) { history.pushState(null, "", "/c/" + id); for (const fn of listeners.popstate || []) fn({}); },
    goPath(path) { history.pushState(null, "", path); for (const fn of listeners.popstate || []) fn({}); },
    asked,
    advance(ms) {
      now += ms;
      for (const t of timers.filter((x) => x.at <= now).sort((a, b) => a.at - b.at)) { timers.splice(timers.indexOf(t), 1); t.f(); }
    },
    updating: () => pills.has("oc-updating"),
  };
}

test("a chat answered from the kept copy is updating until the network's copy is read", async () => {
  const p = page(A);
  await p.read(A, "kept");
  assert.equal(p.updating(), true);
  const res = await p.read(A, "network");
  assert.equal(p.updating(), true, "not until Open WebUI has read the body");
  await res.json();
  assert.equal(p.updating(), false);
});

test("a read Open WebUI never repeats: the mark ends at the hard stop, and the page loads the network's copy once", async () => {
  const p = page(A);
  await p.read(A, "kept");
  p.advance(HARD_STOP_MS - 1);
  assert.equal(p.updating(), true);
  p.advance(1);
  assert.deepEqual(p.reloads, ["/c/" + A]);
  assert.equal(p.store.get("ocReloadedForFreshChat"), A, "that load's first read is not an open: the worker answers it from the network");
  assert.equal(p.updating(), true, "the box stays locked until the page unloads: a reply put in it now would go with the page");
  p.advance(UNLOAD_GRACE_MS);
  assert.equal(p.updating(), false, "a reload that did not unload the page does not leave the box locked");
});

test("A to B to A fast, each open answered from the kept copy and none followed by a refresh: A is not stuck", async () => {
  const p = page(A);
  for (let i = 0; i < 4; i++) {
    await p.read(A, "kept");
    p.go(B);
    await p.read(B, "kept");
    p.go(A);
  }
  await p.read(A, "kept");
  assert.equal(p.updating(), true);
  p.advance(HARD_STOP_MS);
  p.advance(UNLOAD_GRACE_MS);
  assert.equal(p.updating(), false);
});

test("leaving a chat ends its mark: coming back with no new kept answer is not 'updating'", async () => {
  const p = page(A);
  await p.read(A, "kept");
  p.go(B);
  assert.equal(p.updating(), false);
  p.go(A);
  assert.equal(p.updating(), false, "a stale mark of the first visit must not show");
});

test("the hard stop of a chat left is gone: it reloads nothing on another chat", async () => {
  const p = page(A);
  await p.read(A, "kept");
  p.go(B);
  p.advance(HARD_STOP_MS * 2);
  assert.deepEqual(p.reloads, []);
});

test("a read still on its way at the hard stop (a slow network) is waited for, not cut by a reload", async () => {
  const p = page(A);
  await p.read(A, "kept");
  const held = p.hold(A);
  p.advance(HARD_STOP_MS);
  assert.equal(p.updating(), true);
  assert.deepEqual(p.reloads, []);
  held.release();
  const res = await held.read;
  await res.json();
  assert.equal(p.updating(), false);
});

test("each kept answer restarts the stop for its chat", async () => {
  const p = page(A);
  await p.read(A, "kept");
  p.advance(HARD_STOP_MS - 1);
  await p.read(A, "kept");
  p.advance(HARD_STOP_MS - 1);
  assert.equal(p.updating(), true);
  p.advance(1);
  assert.equal(p.updating(), false);
});

// W8's review of #16 (ce0d51f).
test("headers in, the body still downloading at the hard stop: waited for, not thrown away by a reload", async () => {
  const p = page(A);
  await p.read(A, "kept");
  const held = p.bodyHeld(A);
  const res = await held.read;
  p.advance(HARD_STOP_MS);
  assert.deepEqual(p.reloads, []);
  assert.equal(p.updating(), true);
  const body = res.json();
  held.release();
  await body;
  assert.equal(p.updating(), false, "its body ended the mark");
  p.advance(HARD_STOP_MS * 2);
  assert.deepEqual(p.reloads, []);
});

test("a read aborted with its body unread (a quick switch) is no longer waited for", async () => {
  const p = page(A);
  await p.read(A, "kept");
  const abort = new AbortController();
  await p.bodyHeld(A, { signal: abort.signal }).read;
  abort.abort();
  p.advance(HARD_STOP_MS);
  assert.deepEqual(p.reloads, ["/c/" + A]);
});

test("a read that fails is no longer waited for", async () => {
  const p = page(A);
  await p.read(A, "kept");
  p.sandbox.__answer = Promise.reject(new TypeError("Failed to fetch"));
  await p.sandbox.fetch("https://chat.example/api/v1/chats/" + A).catch(() => {});
  p.advance(HARD_STOP_MS);
  assert.deepEqual(p.reloads, ["/c/" + A]);
});

test("the server is down but the device is online: the read after the reload gets the kept copy again, and the page reloads once", async () => {
  const p = page(A);
  await p.read(A, "kept");
  p.advance(HARD_STOP_MS);
  for (let i = 0; i < 3; i++) {
    await p.read(A, "kept");   // the worker's answer when the network's is a 5xx: the kept copy
    await p.settle();
    p.advance(HARD_STOP_MS);
    p.advance(UNLOAD_GRACE_MS);
  }
  assert.deepEqual(p.reloads, ["/c/" + A]);
  assert.equal(p.updating(), false, "the kept copy is on screen and the box is open: nothing better is coming");
});

test("a page that is the reload into the fresh copy does not reload again when its read gets the kept copy", async () => {
  const p = page(A, { reloaded: true });
  await p.read(A, "kept");
  p.advance(HARD_STOP_MS);
  assert.deepEqual(p.reloads, []);
  p.advance(UNLOAD_GRACE_MS);
  assert.equal(p.updating(), false);
});

test("opening the chat again (left and back) is a new open: the hard stop may reload once more", async () => {
  const p = page(A, { reloaded: true });
  await p.read(A, "kept");
  p.go(B);
  p.go(A);
  await p.read(A, "kept");
  p.advance(HARD_STOP_MS);
  assert.deepEqual(p.reloads, ["/c/" + A]);
});

test("a reply waiting from a notification goes along with the hard stop's reload", async () => {
  const p = page(A, { search: "?oc-reply=unsent", token: "user-token" });
  await p.sandbox.ocPushReady;
  await p.settle();
  await p.read(A, "kept");
  p.advance(HARD_STOP_MS);
  assert.deepEqual(p.reloads, ["replace /c/" + A + "?oc-reply=unsent"]);
});

// ELI-570, the root fix (Open WebUI 0.13.5, a folder's tabs view): on every load the app goes to another page and back to the chat
// (the URL is "/" for a moment, then /c/<id> again). That is not the user opening the chat again: this page was reloaded into its
// fresh copy already, and an open read answered from the kept copy again made the mark, the 8 s stop and the next reload, forever.
// Only a different chat clears the once-per-open guard.
test("ROOT: the app going to another page and back to the chat this page was reloaded into is not a new open: no open read", async () => {
  const p = page(A, { reloaded: true });
  p.goPath("/");
  p.go(A);
  await p.read(A, "network");
  assert.equal(p.asked.at(-1).has("x-oc-open"), false, "an open read would be answered from the kept copy again");
});

test("ROOT: that bounce, and the read still answered from the kept copy (server down): the hard stop ends the mark and does not reload", async () => {
  const clock = { ms: NOW_MS };
  const p = page(A, { reloaded: true, clock });
  p.goPath("/");
  p.go(A);
  await p.read(A, "kept");
  p.advance(HARD_STOP_MS);
  p.advance(UNLOAD_GRACE_MS);
  assert.deepEqual(p.reloads, []);
  assert.equal(p.updating(), false);
});

test("ROOT: a loop of loads, each bouncing through another page, reloads once", async () => {
  const store = new Map(), clock = { ms: NOW_MS }, reloads = [];
  for (let load = 0; load < 5; load++) {
    const p = page(A, { store, clock, reloaded: load > 0 && reloads.length > 0 });
    p.goPath("/");
    p.go(A);
    await p.read(A, "auto");   // what the worker answers: the kept copy for an open read, the network's otherwise
    p.advance(HARD_STOP_MS);
    p.advance(UNLOAD_GRACE_MS);
    reloads.push(...p.reloads);
  }
  assert.equal(reloads.length, 1, JSON.stringify(reloads));
});

test("ROOT: going to a different chat is a real navigation: coming back to this one is a new open", async () => {
  const p = page(A, { reloaded: true });
  p.go(B);
  p.go(A);
  await p.read(A, "kept");
  assert.equal(p.asked.at(-1).get("x-oc-open"), "1");
});


// ELI-364: a mouse press on a chat in the sidebar already asks for it (Open WebUI's pressChatHandler), before the page goes there.
const isOpen = (p) => p.asked.at(-1).has("x-oc-open");
test("the read a mouse press makes, before the page goes to the chat, is its open; the refresh after it is not", async () => {
  const p = page(A);
  await p.read(A, "network");
  await p.read(B, "network");   // pressed, still on A
  assert.equal(isOpen(p), true);
  p.go(B);
  await p.read(B, "network");
  assert.equal(isOpen(p), false, "Open WebUI's refresh gets the network's copy");
});
test("a press that opened nothing: the chat gone to instead, and that one later, are opens of their own", async () => {
  const p = page(A);
  await p.read(B, "network");
  p.go("77777777-7777-4888-9999-aaaaaaaaaaaa");
  p.go(B);
  await p.read(B, "network");
  assert.equal(isOpen(p), true);
});
test("ROOT: read while the app is on another page for a moment, the chat this page was reloaded into is still no open", async () => {
  const p = page(A, { reloaded: true });
  p.goPath("/");
  await p.read(A, "network");
  assert.equal(isOpen(p), false);
});

// ELI-364, option B (Open WebUI 0.14.3): Open WebUI's chat view, as the worker serves it (oc-sw.js CHAT_VIEW), shows a kept
// copy as it shows one from its own memory: it asks the server again and swaps the answer in. It says so
// (ocChatFromKept), and tells when the server's copy is the one on screen (ocChatCurrent).
const chatView = (p) => { p.sandbox.ocChatFromKept = true; };
const COMPLETIONS = "https://chat.example/api/chat/completions";
const answers = (p, ...list) => {   // each read of a chat gets the next one
  p.sandbox.fetch;
  let i = 0;
  Object.defineProperty(p.sandbox, "__answer", { configurable: true, get: () => { const a = list[Math.min(i++, list.length - 1)]; return a instanceof Error ? Promise.reject(a) : a.clone(); }, set() {} });
};
const kept = () => new Response("{}", { headers: { "x-oc-kept": "1" } });
const network = () => new Response("{}");
const url = (id) => "https://chat.example/api/v1/chats/" + id;

test("ELI-364: an open says the chat view can swap a kept copy; the stock chat view's does not", async () => {
  const stock = page(A);
  await stock.read(A, "network");
  assert.equal(stock.asked.at(-1).get("x-oc-open"), "1");
  const p = page(A);
  chatView(p);
  await p.read(A, "network");
  assert.equal(p.asked.at(-1).get("x-oc-open"), "kept");
});

test("ELI-364: the chat view can tell a kept copy from the server's", async () => {
  const p = page(A);
  chatView(p);
  await p.opened();
  const old = await (await p.read(A, "kept")).json(), now = await (await p.read(A, "network")).json();
  assert.equal(p.sandbox.ocKeptChat(old), true);
  assert.equal(p.sandbox.ocKeptChat(now), false);
  assert.equal(p.sandbox.ocKeptChat(null), false);
});

test("ELI-364: updating until the server's copy is on screen, not only read", async () => {
  const p = page(A);
  chatView(p);
  await p.read(A, "kept");
  p.sandbox.ocChatRefresh(A);
  await (await p.read(A, "network")).json();
  assert.equal(p.updating(), true);
  p.sandbox.ocChatCurrent(A);
  assert.equal(p.updating(), false);
  assert.deepEqual(p.reloads, []);
});

test("ELI-364: a chat Open WebUI shows from its own memory: its refresh asks for a check, never for the kept copy; a later one for neither", async () => {
  const p = page(A);
  chatView(p);
  p.go(B);
  p.sandbox.ocChatRefresh(B);
  await p.read(B, "network");
  assert.equal(p.asked.at(-1).get("x-oc-open"), "check");
  p.sandbox.ocChatRefresh(B);   // a reconnect
  await p.read(B, "network");
  assert.equal(p.asked.at(-1).get("x-oc-open"), null);
  p.go(A);
  p.sandbox.ocChatRefresh(A);
  p.go(B);   // gone before it was asked
  p.go(A);
  await p.read(A, "network");
  assert.equal(p.asked.at(-1).get("x-oc-open"), "kept", "a chat read for its open again");
});

test("ELI-364: that check with no server: the chat stays marked and is asked for again, the kept copy is not taken for current", async () => {
  const p = page(A);
  chatView(p);
  p.go(B);
  p.sandbox.ocChatRefresh(B);
  answers(p, kept(), network());
  let got = null;
  p.sandbox.fetch(url(B)).then((r) => { got = r; });
  await p.settle();
  assert.equal(got, null);
  assert.equal(p.updating(), true);
  p.socketUp();
  await p.settle();
  await p.settle();
  assert.equal(got?.headers.get("x-oc-kept"), null);
});

for (const [why, failed] of [["the kept copy again (no network)", kept()], ["an error of the server", new Response("{}", { status: 502 })],
  ["not saved here", new Response("{}", { status: 503, headers: { "x-oc-not-saved": "verify" } })], ["a failed request", new TypeError("Failed to fetch")]]) {
  test("ELI-364: the check fails (" + why + "): the mark stays, Open WebUI is not told, and it is asked again when the server is back", async () => {
    const p = page(A);
    chatView(p);
    await p.read(A, "kept");
    p.sandbox.ocChatRefresh(A);
    answers(p, failed, network());
    let got = null;
    p.sandbox.fetch(url(A)).then((r) => { got = r; });
    await p.settle();
    p.advance(HARD_STOP_MS - 1);
    await p.settle();
    assert.equal(got, null, "Open WebUI would empty the chat and go home on an error, and take the kept copy for current");
    assert.equal(p.updating(), true);
    assert.deepEqual(p.reloads, []);
    p.socketUp();   // the server speaks again
    await p.settle();
    await p.settle();
    assert.equal(got?.status, 200);
    assert.equal(got.headers.get("x-oc-kept"), null);
  });
}

test("ELI-364: a check asked before the network was back and failed after it: asked again at once, no other sign comes", async () => {
  const p = page(A);
  chatView(p);
  await p.read(A, "kept");
  p.sandbox.ocChatRefresh(A);
  let fail;
  p.sandbox.__answer = new Promise((_ok, no) => { fail = () => no(new TypeError("Failed to fetch")); });
  let got = null;
  p.sandbox.fetch(url(A)).then((r) => { got = r; });
  await p.settle();
  p.event("online");
  p.sandbox.__answer = network();
  fail();
  await p.settle();
  await p.settle();
  assert.equal(got?.status, 200);
});

test("ELI-364: the check fails, and again on the network's return: asked again at each hard stop, looked at and online only, until the server answers", async () => {
  const p = page(A);
  chatView(p);
  await p.read(A, "kept");
  p.sandbox.ocChatRefresh(A);
  let up = false;
  Object.defineProperty(p.sandbox, "__answer", { configurable: true, get: () => new Response("{}", { status: up ? 200 : 502 }), set() {} });
  let got = null;
  p.sandbox.fetch(url(A)).then((r) => { got = r; });
  await p.settle();
  p.event("online");   // before the network really works
  await p.opened();
  const stop = async () => { p.advance(HARD_STOP_MS); await p.opened(); return got?.status; };
  assert.equal(await stop(), undefined, "still down");
  assert.equal(p.updating(), true);
  up = true;
  p.sandbox.document.visibilityState = "hidden";
  assert.equal(await stop(), undefined, "not looked at");
  p.sandbox.document.visibilityState = "visible";
  p.sandbox.navigator.onLine = false;
  assert.equal(await stop(), undefined, "no network");
  p.sandbox.navigator.onLine = true;
  assert.equal(await stop(), 200);
  assert.deepEqual(p.reloads, []);
});

test("ELI-364: a check's failed answer is not left an open request", async () => {
  const p = page(A);
  chatView(p);
  await p.read(A, "kept");
  p.sandbox.ocChatRefresh(A);
  const failed = new Response("down", { status: 502 });
  failed.clone = () => failed;   // the page gets this very one
  answers(p, failed, network());
  p.sandbox.fetch(url(A));
  await p.settle();
  await p.settle();
  assert.equal(failed.bodyUsed, true);
});

test("ELI-364: access lost (401, 403, 404) is Open WebUI's to handle, at once", async () => {
  for (const status of [401, 403, 404]) {
    const p = page(A);
    chatView(p);
    await p.read(A, "kept");
    p.sandbox.ocChatRefresh(A);
    answers(p, new Response("{}", { status }));
    assert.equal((await p.sandbox.fetch(url(A))).status, status);
  }
});

test("ELI-364: leaving the chat while its check waits for the server ends that wait", async () => {
  const p = page(A);
  chatView(p);
  await p.read(A, "kept");
  p.sandbox.ocChatRefresh(A);
  answers(p, new Response("{}", { status: 502 }));
  const left = new AbortController();
  const read = p.sandbox.fetch(url(A), { signal: left.signal });
  await p.settle();
  left.abort();
  await assert.rejects(read);
});

test("ELI-364: the server's copy never got on screen and nothing is on its way: one reload; after it, still marked, not current", async () => {
  const p = page(A);
  chatView(p);
  await p.read(A, "kept");
  p.advance(HARD_STOP_MS);
  assert.deepEqual(p.reloads, ["/c/" + A]);
  const again = page(A, { store: p.store });
  chatView(again);
  await again.read(A, "kept");
  again.advance(3 * HARD_STOP_MS);
  assert.deepEqual(again.reloads, []);
  assert.equal(again.updating(), true, "an old copy never looks current");
});

test("ELI-364: a message asked for while the chat is its kept copy never reaches the server: it would hang on an old message", async () => {
  const p = page(A);
  chatView(p);
  await p.opened();
  await p.read(A, "kept");
  const before = p.asked.length;
  const send = (chat_id) => p.sandbox.fetch(COMPLETIONS, { method: "POST", body: JSON.stringify({ chat_id }) });
  p.sandbox.__answer = new Response("{}");
  const refused = await send(A);
  assert.equal(refused.status, TOO_EARLY);
  assert.match((await refused.json()).detail, /updating/i);
  assert.equal(p.asked.length, before);
  assert.equal((await send(B)).status, 200, "another chat's is not held");
  p.sandbox.ocChatCurrent(A);
  p.sandbox.__answer = new Response("{}");
  assert.equal((await send(A)).status, 200);
});

// What Open WebUI 0.14.3 posts to /api/v1/chats/<id> (Chat.svelte, Messages.svelte, ChatItem.svelte, Tags.svelte).
const save = (p, id, body) => p.sandbox.fetch(url(id), { method: "POST", body: JSON.stringify(body) });
const WHOLE = { chat: { models: ["old"], history: { currentId: "m2", messages: { m1: {}, m2: {} } }, messages: [{}, {}], files: [] } };

for (const view of ["the chat view that swaps", "the stock one"])
  test("ELI-364: a save of the whole chat from its kept copy never reaches the server (a click in the Overview): " + view, async () => {
    const p = page(A);
    if (view === "the chat view that swaps") chatView(p);
    await p.opened();
    await p.read(A, "kept");
    p.sandbox.__answer = new Response("{}");
    const before = p.asked.length;
    assert.equal((await save(p, A, WHOLE)).status, TOO_EARLY);
    assert.equal((await save(p, A, { chat: { history: WHOLE.chat.history, messages: [{}] } })).status, TOO_EARLY, "an edit, a rating");
    assert.equal(p.asked.length, before);
    assert.equal((await save(p, B, WHOLE)).status, 200, "another chat's goes");
  });

test("ELI-364: such a save is refused until the server's copy is on screen, also once it is read, and goes right after", async () => {
  const p = page(A);
  chatView(p);
  await p.opened();
  await p.read(A, "kept");
  p.sandbox.ocChatRefresh(A);
  await (await p.read(A, "network")).json();
  p.sandbox.__answer = new Response("{}");
  assert.equal((await save(p, A, WHOLE)).status, TOO_EARLY, "read, not on screen");
  p.sandbox.ocChatCurrent(A);
  assert.equal((await save(p, A, WHOLE)).status, 200);
});

// The mark ends before the old copy is gone from the page: at the hard stop's reload, until the page unloads (ELI-732).
for (const view of ["the chat view that swaps", "the stock one"])
  test("ELI-732: the old copy is not saved while the hard stop's reload is on its way: " + view, async () => {
    const p = page(A);
    if (view === "the chat view that swaps") chatView(p);
    await p.opened();
    await p.read(A, "kept");
    p.sandbox.__answer = new Response("{}");
    p.advance(HARD_STOP_MS);
    assert.deepEqual(p.reloads, ["/c/" + A]);
    assert.equal((await save(p, A, WHOLE)).status, TOO_EARLY);
    assert.equal((await save(p, B, WHOLE)).status, 200, "another chat's goes");
  });

test("ELI-732: nor when that reload did not unload the page: the old copy is on screen until the server's comes", async () => {
  const p = page(A);
  chatView(p);
  await p.opened();
  await p.read(A, "kept");
  p.sandbox.__answer = new Response("{}");
  p.advance(HARD_STOP_MS);
  p.advance(UNLOAD_GRACE_MS);
  assert.equal((await save(p, A, WHOLE)).status, TOO_EARLY);
  p.sandbox.ocChatCurrent(A);
  assert.equal((await save(p, A, WHOLE)).status, 200);
});

test("ELI-732: a chat left while updating: Open WebUI's memory has the old copy, and it is not saved from beside until the server's is shown", async () => {
  const p = page(A);
  chatView(p);
  await p.opened();
  assert.equal(p.sandbox.ocOldCopy(A), false);
  await p.read(A, "kept");
  p.go(B);
  p.sandbox.__answer = new Response("{}");
  assert.equal(p.updating(), false);
  assert.equal(p.sandbox.ocOldCopy(A), true, "a tab beside does not start from it");
  assert.equal((await save(p, A, WHOLE)).status, TOO_EARLY);
  assert.equal((await save(p, A, { chat: { title: "t" } })).status, 200, "what is no copy goes");
  p.sandbox.ocChatCurrent(A);
  assert.equal(p.sandbox.ocOldCopy(A), false);
  assert.equal((await save(p, A, WHOLE)).status, 200);
});

test("ELI-732: with the stock chat view, which does not say when the server's copy is shown, a chat left can be saved again", async () => {
  const p = page(A);
  await p.opened();
  await p.read(A, "kept");
  p.go(B);
  p.sandbox.__answer = new Response("{}");
  assert.equal((await save(p, A, WHOLE)).status, 200);
});

test("ELI-364: what carries no history goes from a kept copy too, without the copy's own list of files", async () => {
  const p = page(A);
  chatView(p);
  await p.opened();
  await p.read(A, "kept");
  p.sandbox.__answer = new Response("{}");
  const bodies = [];
  p.passed(bodies);
  for (const body of [{ chat: { title: "t" } }, { chat: { tags: ["x"] } }, { chat: { machine_id: "m", working_directory: "" } },
    { chat: {}, variables: { a: 1 } }, { chat: { history: { currentId: "v", messages: { v: { content: "spoken" } } } } }]) {
    assert.equal((await save(p, A, body)).status, 200);
    assert.deepEqual(JSON.parse(bodies.at(-1)), body);
  }
  assert.equal((await save(p, A, { chat: { files: [{ id: "old" }], models: ["new"] } })).status, 200);
  assert.deepEqual(JSON.parse(bodies.at(-1)), { chat: { models: ["new"] } }, "the model picked goes, the old list of files does not");
  const n = bodies.length;
  assert.equal((await save(p, A, { chat: { files: [{ id: "old" }] } })).status, TOO_EARLY);
  assert.equal(bodies.length, n);
  p.sandbox.ocChatCurrent(A);
  assert.equal((await save(p, A, { chat: { files: [{ id: "f" }] } })).status, 200);
  assert.deepEqual(JSON.parse(bodies.at(-1)), { chat: { files: [{ id: "f" }] } });
});

test("ELI-364: the branch picked on the kept copy is shown again on the server's, before a held message goes; once, and only in its chat", async () => {
  const p = page(A);
  chatView(p);
  await p.opened();
  await p.read(A, "kept");
  const shown = [], show = (id) => shown.push(id);
  assert.equal(p.sandbox.ocChatPicked(A), false);
  await save(p, A, WHOLE);
  assert.equal(p.sandbox.ocChatPicked(A), true);
  const held = p.sandbox.ocHoldSend(A, () => "text").then(() => shown.push("sent"));
  p.sandbox.ocChatCurrent(A, show);
  await held;
  assert.deepEqual(shown, ["m2", "sent"]);
  p.sandbox.ocChatCurrent(A, show);
  assert.deepEqual(shown, ["m2", "sent"]);
  await p.read(A, "kept");
  await save(p, A, WHOLE);
  p.go(B);
  assert.equal(p.sandbox.ocChatPicked(A), false, "left");
});

test("ELI-364: a chat beside the page's (a tab in its panel): only the first read of it is an open, a refresh never takes the kept copy", async () => {
  const p = page(A);
  chatView(p);
  await p.opened();
  const asks = async () => { const n = p.asked.length; await p.read(B, "network"); return p.asked[n].get("x-oc-open"); };
  assert.equal(await asks(), "kept", "it can be the sidebar's, asked on the mouse press");
  assert.equal(await asks(), null, "its kept copy is not taken there: asked again");
  p.sandbox.ocChatCurrent(B);
  assert.equal(await asks(), null, "a reconnect");
  await p.read(A, "network");
  assert.equal(await asks(), null);
  p.go(B);
  await p.read(B, "network");
  p.go(A);
  assert.equal(await asks(), "kept", "the page has been there since: an open again");
});

test("ELI-364: a waiting message of the outbox does not go on a kept copy either, and the answer is no final refusal", async () => {
  const p = page(A);
  chatView(p);
  await p.opened();
  const bound = (id) => p.sandbox.fetch("https://chat.example/oc-push-state", { method: "POST",
    headers: { "x-oc-account": "u", "x-oc-send": "1" }, body: JSON.stringify({ chat_id: id }) });
  await p.read(A, "kept");
  p.sandbox.__answer = new Response("{}");
  const before = p.asked.length;
  assert.equal((await bound(A)).status, TOO_EARLY, "the outbox tries later (tryLater); a 409 would leave it for the person");
  assert.equal(p.asked.length, before);
  assert.equal((await bound(B)).status, 200, "another chat's goes");
  p.sandbox.ocChatCurrent(A);
  p.sandbox.__answer = new Response("{}");
  assert.equal((await bound(A)).status, 200);
});

// A button in the messages, and what a click on it does: `press` is true if the page script stopped the click.
const messageButton = (p, clicks, name) => {
  const button = { isConnected: true, busy: false, setAttribute() { button.busy = true; }, removeAttribute() { button.busy = false; }, click() { if (!button.press()) clicks.push(name); } };
  button.press = (target = { closest: () => button }) => {
    let stopped = false;
    const e = { target, preventDefault() {}, stopImmediatePropagation() { stopped = true; } };
    for (const fn of p.docListeners.click || []) fn(e);
    return stopped;
  };
  return button;
};
const NOTICE = "oc-push-notice";
const said = (p) => p.pills.get(NOTICE)?.textContent || "";

test("ELI-364: a click on a message's button (save an edit, rate, merge) is held while updating, and done once on the server's copy", async () => {
  const p = page(A), clicks = [];
  chatView(p);
  const save = messageButton(p, clicks, "save"), cancel = messageButton(p, clicks, "cancel");
  assert.equal(save.press(), false);
  await p.read(A, "kept");
  assert.equal(save.press({ closest: () => null }), false, "elsewhere");
  assert.equal(save.press(), true);
  assert.equal(save.press(), true);
  assert.equal(save.busy, true);
  p.sandbox.ocChatCurrent(A);
  await p.settle();
  assert.deepEqual(clicks, [], "not before Open WebUI has drawn that copy");
  p.advance(0);
  assert.deepEqual([clicks, save.busy, said(p)], [["save"], false, ""]);
  await p.read(A, "kept");
  save.press();
  cancel.press();
  p.sandbox.ocChatCurrent(A);
  await p.settle();
  p.advance(0);
  assert.deepEqual([clicks, save.busy], [["save", "cancel"], false], "the last one counts");
});

test("ELI-364: a held click that cannot be done is said, not lost in silence: a silent server, the message gone, the chat left does nothing", async () => {
  for (const why of ["silent", "gone", "left"]) {
    const p = page(A), clicks = [];
    chatView(p);
    const save = messageButton(p, clicks, "save");
    await p.read(A, "kept");
    save.press();
    if (why === "silent") p.advance(5000);
    if (why === "gone") save.isConnected = false;
    if (why === "left") p.go(B);
    p.sandbox.ocChatCurrent(A);
    await p.settle();
    p.advance(0);
    assert.deepEqual(clicks, [], why);
    assert.match(said(p), why === "left" ? /^$/ : /^Not done: this chat is still updating/, why);
  }
});

test("ELI-364: a held click and a held message do not mix: one at a time, and what waits is said", async () => {
  const p = page(A), clicks = [];
  chatView(p);
  const save = messageButton(p, clicks, "save");
  await p.read(A, "kept");
  save.press();
  assert.equal(await p.sandbox.ocHoldSend(A, () => "text"), false);
  assert.match(said(p), /^Not sent/);
  p.pills.delete(NOTICE);
  p.sandbox.ocChatCurrent(A);
  await p.settle();
  p.advance(0);
  assert.deepEqual(clicks, ["save"]);
  await p.read(A, "kept");
  const sent = p.sandbox.ocHoldSend(A, () => "text");
  assert.equal(save.press(), true);
  assert.match(said(p), /^Not done/);
  p.sandbox.ocChatCurrent(A);
  assert.equal(await sent, true);
  p.advance(0);
  assert.deepEqual(clicks, ["save"]);
});

test("ELI-364: with the stock chat view the click is not done and that is said: the edit stays open with its text", async () => {
  const p = page(A), clicks = [];
  const save = messageButton(p, clicks, "save");
  await p.read(A, "kept");
  assert.equal(save.press(), true);
  assert.match(said(p), /^Not done/);
});

test("ELI-364: a refused save is said, except for a pick in the Overview, where nothing was written", async () => {
  const p = page(A);
  chatView(p);
  await p.opened();
  await p.read(A, "kept");
  await save(p, A, WHOLE);
  assert.equal(said(p), "");
  for (const chat of [{ files: [] }, { history: WHOLE.chat.history, messages: [{}] }]) {
    p.pills.delete(NOTICE);
    await save(p, A, { chat });
    assert.match(said(p), /^Not saved: this chat was still updating/);
  }
});

test("ELI-364: the messages drawn grow by those the swap brings in, once; a chat not swapped, or another branch, keeps its count", async () => {
  const p = page(A);
  chatView(p);
  const messages = { a: { parentId: null }, b: { parentId: "a" }, c: { parentId: "b" }, d: { parentId: "c" }, x: { parentId: "a" } };
  const count = (from, to, n = 8) => p.sandbox.ocShownCount(messages, from, to, n);
  assert.equal(count("b", "d"), 8, "no kept copy on screen: Open WebUI's own");
  await p.read(A, "kept");
  p.sandbox.ocChatRefresh(A);
  assert.equal(count(null, "b"), 8, "the kept copy itself being drawn");
  assert.equal(count("b", "x"), 8, "another branch");
  assert.equal(count("b", "d", null), null, "all are drawn already");
  p.sandbox.ocChatRefresh(A);
  p.sandbox.ocChatCurrent(A);   // before or after Open WebUI draws them
  assert.equal(count("b", "d"), 10);
  assert.equal(count("b", "d"), 8, "a message sent later slides the list, as before");
  p.sandbox.ocChatRefresh(A);
  p.go(B);
  assert.equal(count("b", "d"), 8, "another chat");
});

// ELI-364: Open WebUI's submitPrompt (Enter, the button, dictation, a voice call) asks ocHoldSend first (oc-sw.js CHAT_VIEW). While
// the kept copy is on screen the send waits; the box stays as it is. `box`: Open WebUI's own text and number of files.
const STALL_MS = 5000;
async function heldPage({ on = A } = {}) {
  const p = page(on, { token: "user-token" });
  chatView(p);
  const box = { text: "hello", files: 0 }, input = {}, attributes = new Map();
  const form = { inert: false, style: {}, dataset: {} };
  p.pills.set("chat-input", { innerText: "hello", contains: (x) => x === input, closest: () => form });
  p.pills.set("send-message-button", { setAttribute: (k, v) => attributes.set(k, v), removeAttribute: (k) => attributes.delete(k) });
  await p.opened();
  await p.read(on, "kept");
  p.sandbox.ocChatRefresh(on);
  const sends = [];   // what each send came to: true, it goes out
  const send = (chat = on) => {
    const n = sends.push("held") - 1, hold = p.sandbox.ocHoldSend(chat, () => JSON.stringify(box));
    if (!hold) sends[n] = true;
    else hold.then((go) => { sends[n] = go; });
  };
  const type = () => { for (const fn of p.docListeners.input || []) fn({ isTrusted: true, target: input }); };
  return { ...p, box, form, sends, send, type, busy: () => attributes.get("aria-busy") === "true", notice: () => p.pills.get(NOTICE)?.textContent || "" };
}

test("ELI-364: a send on the kept copy waits for the server's, once, however often it is asked for; the box is never locked", async () => {
  const p = await heldPage();
  assert.equal(p.form.inert, false);
  p.send();
  p.send();
  await p.settle();
  assert.deepEqual(p.sends, ["held", false]);
  assert.equal(p.busy(), true, "shown at the button");
  assert.equal(p.form.inert, false);
  p.sandbox.ocChatCurrent(A);
  await p.settle();
  assert.deepEqual(p.sends, [true, false]);
  assert.equal(p.busy(), false);
  assert.equal(p.notice(), "");
  p.send();
  assert.equal(p.sends.at(-1), true, "the server's copy is on screen: at once");
});

test("ELI-364: the stock chat view, which can hold no send, keeps the box locked", async () => {
  const p = page(A);
  const form = { inert: false, style: {}, dataset: {} };
  p.pills.set("chat-input", { closest: () => form });
  await p.read(A, "kept");
  assert.equal(form.inert, true);
});

for (const [why, change] of [["the text is changed", (p) => p.type()], ["the person goes to another chat", (p) => p.go(B)],
  ["the person goes to another chat and back", (p) => { p.go(B); p.go(A); }]]) {
  test("ELI-364: " + why + " while a send is held: it is not sent, then or later", async () => {
    const p = await heldPage();
    p.send();
    change(p);
    await p.settle();
    assert.deepEqual(p.sends, [false]);
    assert.equal(p.busy(), false);
    p.sandbox.ocChatCurrent(A);
    p.sandbox.ocChatCurrent(B);
    await p.settle();
    assert.deepEqual(p.sends, [false]);
  });
}

test("ELI-364: a file added, or a text put in by something else, while a send is held: that was not what was sent", async () => {
  for (const change of [{ files: 1 }, { text: "other" }]) {
    const p = await heldPage();
    p.send();
    Object.assign(p.box, change);
    p.sandbox.ocChatCurrent(A);
    await p.settle();
    assert.deepEqual(p.sends, [false]);
  }
});

test("ELI-364: a check that nothing arrives of: the hold ends, said, and the next send is held anew", async () => {
  const p = await heldPage();
  p.hold(A);
  p.send();
  p.advance(STALL_MS - 1);
  await p.settle();
  assert.deepEqual(p.sends, ["held"]);
  p.advance(1);
  await p.settle();
  assert.deepEqual(p.sends, [false]);
  assert.equal(p.busy(), false);
  assert.match(p.notice(), /^Not sent/);
  p.send();
  p.sandbox.ocChatCurrent(A);
  await p.settle();
  assert.deepEqual(p.sends, [false, true]);
});

// The check's answer, in pieces.
function inPieces(p) {
  let to;
  const res = new Response(new ReadableStream({ start(c) { to = c; } }));
  res.itself = true;   // not a clone of it
  p.sandbox.__answer = res;
  const read = p.sandbox.fetch(url(A)).then((r) => r.json());
  read.catch(() => {});
  return { read, piece: async (t) => { to.enqueue(new TextEncoder().encode(t)); await p.settle(); await p.settle(); }, end: async () => { to.close(); await p.settle(); await p.settle(); },
    cut: async () => { to.error(new TypeError("network error")); await p.settle(); await p.settle(); } };
}

test("ELI-364: a slow download that keeps coming holds the send as long as it takes, and is read whole", async () => {
  const p = await heldPage();
  const slow = inPieces(p);
  await p.settle();
  p.send();
  for (const t of ['{"a":', '"', "x", "y", "z", '"', "}"]) {
    p.advance(STALL_MS - 1);
    await slow.piece(t);
  }
  assert.deepEqual(p.sends, ["held"]);
  assert.equal(p.busy(), true);
  await slow.end();
  assert.equal((await slow.read).a, "xyz");
  p.sandbox.ocChatCurrent(A);
  await p.settle();
  assert.deepEqual(p.sends, [true]);
  assert.equal(p.notice(), "");
});

test("ELI-364: a download that stops coming, or breaks off, ends the hold, said", async () => {
  for (const how of ["stops", "breaks off"]) {
    const p = await heldPage();
    const slow = inPieces(p);
    await p.settle();
    p.send();
    p.advance(STALL_MS - 1);
    await slow.piece('{"a":');
    if (how === "stops") p.advance(STALL_MS);
    else await slow.cut();
    await p.settle();
    assert.deepEqual(p.sends, [false], how);
    assert.match(p.notice(), /^Not sent/, how);
  }
});

test("ELI-364: the text changed at the very moment the server's copy comes: sent once or not at all, in either order", async () => {
  for (const [first, second, goes] of [["type", "current", false], ["current", "type", true]]) {
    const p = await heldPage();
    const does = { type: () => p.type(), current: () => p.sandbox.ocChatCurrent(A) };
    p.send();
    does[first]();
    does[second]();
    await p.settle();
    assert.deepEqual(p.sends, [goes], first);
    p.sandbox.ocChatCurrent(A);
    p.type();
    await p.settle();
    assert.deepEqual(p.sends, [goes], first);
  }
});

test("ELI-364: a check that fails ends the hold at once, said", async () => {
  const p = await heldPage();
  p.send();
  answers(p, new Response("{}", { status: 502 }));
  p.sandbox.fetch(url(A));
  await p.settle();
  await p.settle();
  assert.deepEqual(p.sends, [false]);
  assert.match(p.notice(), /^Not sent/);
});

test("ELI-364: a page on its way out (the hard stop's reload) sends nothing from the kept copy", async () => {
  const p = await heldPage();
  p.advance(HARD_STOP_MS);
  assert.deepEqual(p.reloads, ["/c/" + A]);
  p.send();
  await p.settle();
  assert.deepEqual(p.sends, ["held"]);
});

test("ELI-364: another chat's send (a side chat) is not held", async () => {
  const p = await heldPage();
  p.send(B);
  assert.deepEqual(p.sends, [true]);
});

// ELI-733: a tab beside starts from the server's copy (oc-sw.js CHAT_VIEW asks here, with Open WebUI's read), not from Open WebUI's memory.
const SILENT_MS = 4200;
const serversCopy = (p, id = B, signal = new AbortController().signal) =>
  p.sandbox.ocServersCopy(id, async () => (await p.sandbox.fetch("https://chat.example/api/v1/chats/" + id, { signal })).json(), SILENT_MS, signal);
const state = async (p, work) => { const out = { is: "waits" }; work.then((v) => { out.is = v; }); await p.settle(); return () => out.is; };
const beside = async () => { const p = page(A); chatView(p); await p.opened(); return p; };

test("ELI-733: the tab beside gets the server's copy, and it is no open: the kept copy does not answer it", async () => {
  const p = await beside();
  p.sandbox.__answer = Response.json({ id: B });
  const before = p.asked.length;
  assert.equal((await serversCopy(p)).id, B);
  const asked = p.asked.slice(before);
  assert.ok(asked.length > 0);
  assert.ok(asked.every((h) => !h.has("x-oc-open")));
});

test("ELI-733: offline there is none, and nothing is asked", async () => {
  const p = await beside();
  p.sandbox.navigator.onLine = false;
  const before = p.asked.length;
  assert.equal(await serversCopy(p), null);
  assert.equal(p.asked.length, before);
});

for (const [why, answer] of Object.entries({
  "the read fails": () => Promise.reject(new TypeError("failed")),
  "the kept copy answers": () => new Response("{}", { headers: { "x-oc-kept": "1" } }),
  "the answer is no chat": () => new Response("<html>", { status: 502 }),
})) test("ELI-733: " + why + ": none, at once", async () => {
  const p = await beside();
  p.sandbox.__answer = answer();
  assert.equal(await serversCopy(p), null);
});

test("ELI-733: a server that says nothing is not waited for longer than the worker does", async () => {
  const p = await beside();
  p.hold(B).read.catch(() => {});
  const now = await state(p, serversCopy(p));
  p.advance(SILENT_MS - 1);
  await p.settle();
  assert.equal(now(), "waits");
  p.advance(1);
  await p.settle();
  assert.equal(now(), null);
});

// The answer to a chat's read in pieces, sent by hand.
function copyInPieces(p, id) {
  let to;
  const res = new Response(new ReadableStream({ start(c) { to = c; } }));
  res.itself = true;   // not a clone of it
  p.sandbox.__answer = res;
  const copy = serversCopy(p, id);
  const send = async (text) => { if (text === null) to.close(); else to.enqueue(new TextEncoder().encode(text)); await p.settle(); await p.settle(); };
  return { copy, send };
}

test("ELI-733: a long chat on a slow line is waited for while pieces of it come; a server silent in the middle of it is not", async () => {
  for (const ends of ["whole", "silent"]) {
    const p = await beside();
    const { copy, send } = copyInPieces(p, B);
    p.asked.length = 0;
    const now = await state(p, copy);
    p.sandbox.__answer = undefined;   // the page's own requests get theirs
    await send('{"id":');
    for (let i = 0; i < 5; i++) {
      p.advance(SILENT_MS - 1);
      await send(" ");
      assert.equal(now(), "waits", "a piece came in time");
    }
    if (ends === "whole") {
      await send('"' + B + '"}');
      await send(null);
      assert.equal((await copy).id, B);
      continue;
    }
    p.advance(SILENT_MS - 1);
    await p.settle();
    assert.equal(now(), "waits");
    p.advance(1);
    await p.settle();
    assert.equal(now(), null);
  }
});

test("ELI-733: headers and then nothing: no longer than a server that says nothing at all", async () => {
  const p = await beside();
  const { copy } = copyInPieces(p, B);
  const now = await state(p, copy);
  p.advance(SILENT_MS);
  await p.settle();
  assert.equal(now(), null);
});

test("ELI-733: left and opened again: the first wait's end does not end the second one's", async () => {
  const p = await beside();
  let fail;
  const first = p.sandbox.ocServersCopy(B, () => new Promise((_ok, no) => { fail = no; }), SILENT_MS);
  const { copy, send } = copyInPieces(p, B);
  const now = await state(p, copy);
  p.sandbox.__answer = undefined;
  fail(new DOMException("left", "AbortError"));
  assert.equal(await first, null);
  p.advance(SILENT_MS - 1);
  await send('{"id":');
  p.advance(SILENT_MS - 1);
  await send('"' + B + '"}');
  assert.equal(now(), "waits");
  await send(null);
  assert.equal((await copy).id, B);
});

test("ELI-721: the page reads the list of shown notifications in its turn with the worker's shows, and goes without after a while", async () => {
  const turn = [];
  for (const [how, request] of Object.entries({
    given: async (_n, _o, work) => { turn.push("start"); await work(); turn.push("end"); },
    "not given": async () => { throw new DOMException("late", "TimeoutError"); },
  })) {
    const p = page(A);
    const reg = await p.sandbox.navigator.serviceWorker.getRegistration();
    let closed = 0;
    reg.getNotifications = async () => { turn.push("list"); return [{ tag: "chat-" + A, timestamp: 1, close: () => { closed++; } }]; };
    p.sandbox.navigator.locks = { request };
    await p.opened();
    turn.length = 0;
    closed = 0;
    p.go(B);
    p.go(A);
    await p.opened();
    await p.settle();
    assert.ok(closed > 0, how);
    if (how === "given") for (let i = 0; i < turn.length; i++) if (turn[i] === "list") assert.equal(turn.slice(0, i).lastIndexOf("start") > turn.slice(0, i).lastIndexOf("end"), true, turn.join());
  }
});

test("ELI-733: progress on one read cannot extend another wait for the same chat", async () => {
  for (const active of [0, 1]) {
    const p = await beside();
    const reads = [copyInPieces(p, B), copyInPieces(p, B)];
    const silent = await state(p, reads[1 - active].copy);
    p.advance(SILENT_MS - 1);
    await reads[active].send('{"id":');
    p.advance(1);
    await p.settle();
    assert.equal(silent(), null);
    await reads[active].send('1}');
    await reads[active].send(null);
    assert.equal((await reads[active].copy).id, 1);
  }
});
