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
const NOW_MS = 1_800_000_000_000;
const SERVED_COPY = "copy-the-open-was-answered", NETWORK_COPY = "copy-the-network-has-since";

// `store`: a sessionStorage that outlives this page (the next load of the tab gets it); `clock`: {ms}, the page's Date.now().
function page(startAt, { reloaded = false, search = "", token = "", store: kept, clock = { ms: NOW_MS } } = {}) {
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
  const listeners = {}, swListeners = [];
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
    document: { documentElement: {}, body, visibilityState: "visible", createElement: element, addEventListener() {},
      getElementById: (id) => pills.get(id) || null, querySelector: () => null, querySelectorAll: () => [] },
    matchMedia: () => ({ matches: false }),
    localStorage: { getItem: (k) => (k === "token" && token ? token : null), setItem() {}, removeItem() {} },
    sessionStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) },
    history, location, MutationObserver: class { observe() {} disconnect() {} }, WebSocket: FakeSocket,
    fetch: async (_input, init) => { asked.push(init?.headers instanceof Headers ? init.headers : new Headers(init?.headers)); 
      // "auto": the worker's rule: the kept copy for an open read (x-oc-open), the network's for any other.
      if (sandbox.__auto) return new Response("{}", { status: 200, headers: asked.at(-1).has("x-oc-open") ? { "x-oc-kept": "1", "x-oc-copy": SERVED_COPY } : {} });
      return sandbox.__answer ?? new Response("{}"); },
    addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); },
    setTimeout: (f, ms) => { const t = { f, at: now + (ms || 0) }; timers.push(t); return t; },
    clearTimeout: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
    Date: class extends Date { static now() { return clock.ms; } },
    URL, URLSearchParams, Headers, Request: class {}, Response, crypto: globalThis.crypto, TextEncoder, atob, queueMicrotask, console,
  };
  sandbox.window = sandbox;
  vm.runInNewContext(fs.readFileSync(PUSH, "utf8").replaceAll("__VAPID_PUBLIC_KEY__", token ? "test-vapid-public-key" : "").replaceAll("__FUNCTION_ID__", "web_push"), sandbox);
  const settle = () => new Promise((r) => setImmediate(r));
  return {
    sandbox, pills, reloads, settle, store,
    // Open WebUI reads the chat: the worker answers `from` ("kept" with the marker, else the network's).
    async read(id, from) {
      sandbox.__auto = from === "auto";
      sandbox.__answer = from === "kept"
        ? new Response("{}", { status: 200, headers: { "x-oc-kept": "1", "x-oc-copy": SERVED_COPY } }) : new Response("{}", { status: 200 });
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
      let release;
      const res = new Response("{}", { status: 200 });
      res.json = () => new Promise((ok) => { release = () => ok({}); });
      sandbox.__answer = res;
      const read = sandbox.fetch("https://chat.example/api/v1/chats/" + id, init);
      return { read, release: () => release() };
    },
    // Open WebUI's socket is up (the server spoke).
    socketUp() { const s = new sandbox.WebSocket("wss://chat.example/ws/socket.io/?EIO=4"); s.on.message?.({}); },
    // The worker's CHAT_FRESH: the network's copy of the chat is kept, named `copy` (SERVED_COPY: the one the kept answers had).
    fresh(id, copy) { for (const f of swListeners) f({ data: { type: "oc-chat-fresh", path: "/api/v1/chats/" + id, copy } }); },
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

// ELI-584: Open WebUI 0.13.5 can skip its second read, and the kept copy was then the final state for the 8 s of the
// hard stop (a new message since the last open stayed unseen). The worker now says whether the network's copy differs.
const FRESH_GRACE_MS = Number(process.env.OC_FRESH_GRACE_MS || 1500);

test("ELI-584: the network's copy differs and Open WebUI's socket is up: the page waits a grace for its refresh, then loads the copy", async () => {
  const p = page(A);
  p.socketUp();
  await p.read(A, "kept");
  p.fresh(A, NETWORK_COPY);
  assert.deepEqual(p.reloads, [], "Open WebUI's own refresh gets its grace first");
  p.advance(FRESH_GRACE_MS);
  assert.deepEqual(p.reloads, ["/c/" + A], "no refresh came: not the 8 s hard stop, the grace");
});

test("ELI-584: Open WebUI's refresh came within the grace: no reload", async () => {
  const p = page(A);
  p.socketUp();
  await p.read(A, "kept");
  p.fresh(A, NETWORK_COPY);
  const res = await p.read(A, "network");
  await res.json();
  p.advance(HARD_STOP_MS);
  assert.deepEqual(p.reloads, []);
  assert.equal(p.updating(), false);
});

test("ELI-584: the network's copy is the one on screen: the mark ends at once, no reload, no 8 s of 'Updating…'", async () => {
  const p = page(A);
  p.socketUp();
  await p.read(A, "kept");
  p.fresh(A, SERVED_COPY);
  assert.equal(p.updating(), false);
  p.advance(HARD_STOP_MS);
  assert.deepEqual(p.reloads, []);
});

test("ELI-584: a read of the chat on its way when the grace ends is waited for, not cut by a reload", async () => {
  const p = page(A);
  p.socketUp();
  await p.read(A, "kept");
  p.fresh(A, NETWORK_COPY);
  const held = p.hold(A);
  p.advance(FRESH_GRACE_MS);
  assert.deepEqual(p.reloads, []);
  held.release();
  await held.read;
});

test("ELI-584: the chat was left within the grace: nothing reloads on the other chat", async () => {
  const p = page(A);
  p.socketUp();
  await p.read(A, "kept");
  p.fresh(A, NETWORK_COPY);
  p.go(B);
  p.advance(FRESH_GRACE_MS + HARD_STOP_MS);
  assert.deepEqual(p.reloads, []);
});

test("ELI-584: the network's copy differs, then a later one is the same as the copy on screen (another tab's read): the page still loads it", async () => {
  const p = page(A);
  p.socketUp();
  await p.read(A, "kept");
  p.fresh(A, NETWORK_COPY);
  p.fresh(A, SERVED_COPY);
  assert.equal(p.updating(), true, "the later message does not end the mark");
  p.advance(FRESH_GRACE_MS);
  assert.deepEqual(p.reloads, ["/c/" + A]);
});

test("ELI-584: with no socket the page loads the different copy at once, and a later same copy does not cancel it", async () => {
  const p = page(A);
  await p.read(A, "kept");
  p.fresh(A, NETWORK_COPY);
  assert.deepEqual(p.reloads, ["/c/" + A]);
});

test("ELI-584: a copy with no name (kept by an older worker) is taken as different", async () => {
  const p = page(A);
  p.socketUp();
  await p.read(A, "kept");
  p.fresh(A, undefined);
  p.advance(FRESH_GRACE_MS);
  assert.deepEqual(p.reloads, ["/c/" + A]);
});

test("ELI-584: a new open of the chat starts again: the copy it was answered is the one the network's is compared with", async () => {
  const p = page(A);
  p.socketUp();
  await p.read(A, "kept");
  p.fresh(A, NETWORK_COPY);
  p.go(B);
  p.go(A);
  await p.read(A, "auto");   // a new open, answered the copy kept since: SERVED_COPY
  p.fresh(A, SERVED_COPY);
  assert.equal(p.updating(), false);
  p.advance(FRESH_GRACE_MS + HARD_STOP_MS);
  assert.deepEqual(p.reloads, []);
});

test("ELI-584: two messages that the network's copy is in (one per read the worker fetched) reload the page once, not twice", async () => {
  // A second reload before the first unloaded the page sets the mark again after the first load took it: that load's first
  // read was then an open, answered the kept copy again (seen in the folders-tab e2e: a reload loop).
  const p = page(A);
  await p.read(A, "kept");
  p.fresh(A, NETWORK_COPY);
  p.fresh(A, NETWORK_COPY);
  assert.deepEqual(p.reloads, ["/c/" + A]);
});
