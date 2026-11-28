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

function page(startAt) {
  const timers = [];
  let now = 0;
  const pills = new Map();
  const reloads = [], store = new Map();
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
  const listeners = {};
  const location = { pathname: "/c/" + startAt, search: "", hash: "", href: "https://chat.example/c/" + startAt, origin: "https://chat.example",
    reload() { reloads.push(location.pathname); }, replace(u) { reloads.push("replace " + u); } };
  const history = { state: null, pushState(_s, _t, u) { location.pathname = u; }, replaceState(_s, _t, u) { location.pathname = u; } };
  const sandbox = {
    navigator: { userAgent: "Mozilla/5.0 (Linux; Android 14) Chrome/140", onLine: true, connection: { addEventListener() {} },
      serviceWorker: { controller: null, register: async () => reg, ready: Promise.resolve(reg), getRegistration: async () => reg, addEventListener() {}, startMessages() {} } },
    PushManager: class {}, Notification: { permission: "default", requestPermission: async () => "default" },
    caches: { has: async () => false, open: async () => ({ match: async () => undefined, put: async () => {}, delete: async () => false }) },
    document: { documentElement: {}, body, visibilityState: "visible", createElement: element, addEventListener() {},
      getElementById: (id) => pills.get(id) || null, querySelector: () => null, querySelectorAll: () => [] },
    matchMedia: () => ({ matches: false }),
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) },
    history, location, MutationObserver: class { observe() {} disconnect() {} }, WebSocket: class {},
    fetch: async () => sandbox.__answer,
    addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); },
    setTimeout: (f, ms) => { const t = { f, at: now + (ms || 0) }; timers.push(t); return t; },
    clearTimeout: (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
    URL, URLSearchParams, Headers, Request: class {}, Response, crypto: globalThis.crypto, TextEncoder, atob, queueMicrotask, console,
  };
  sandbox.window = sandbox;
  vm.runInNewContext(fs.readFileSync(PUSH, "utf8").replaceAll("__VAPID_PUBLIC_KEY__", "").replaceAll("__FUNCTION_ID__", "web_push"), sandbox);
  const settle = () => new Promise((r) => setImmediate(r));
  return {
    sandbox, pills, reloads, settle, store,
    // Open WebUI reads the chat: the worker answers `from` ("kept" with the marker, else the network's).
    async read(id, from) {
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
    go(id) { history.pushState(null, "", "/c/" + id); for (const fn of listeners.popstate || []) fn({}); },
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
  assert.equal(p.updating(), false);
  assert.deepEqual(p.reloads, ["/c/" + A]);
  assert.equal(p.store.get("ocReloadedForFreshChat"), A, "that load's first read is not an open: the worker answers it from the network");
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
