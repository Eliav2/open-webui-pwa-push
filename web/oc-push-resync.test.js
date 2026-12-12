// node --test web/oc-push-resync.test.js: a chat left on screen while the app was away is read again when the page
// comes back (ELI-619). Open WebUI 0.13.5 reads the chat again on a socket reconnect only when no task of it runs and
// its last reply is unfinished (Chat.svelte handleSocketConnect), and never on a return to the front: a phone that was
// away while the desktop moved the chat on kept the old messages, and a finished reply's spinner, until a manual reload.
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import vm from "node:vm";

const PUSH = process.env.OC_PUSH || new URL("oc-push.js", import.meta.url);
const CHAT = "11111111-2222-4333-8444-555555555555";
const A1 = "aaaaaaaa-0000-4000-8000-000000000001", U2 = "aaaaaaaa-0000-4000-8000-000000000002";
const A2 = "aaaaaaaa-0000-4000-8000-000000000003";

/** One message on the screen: Open WebUI's id="message-<id>", running = its cursor/shimmer/spinner is drawn. */
const shown = (id, running = false) => ({ id: "message-" + id, querySelector: (sel) => (running && /shimmer|cursor|spin/.test(sel) ? {} : null) });
const chatOf = (leaf, done) => ({ chat: { history: { currentId: leaf, messages: {
  [A1]: { id: A1, role: "assistant", done: true }, [U2]: { id: U2, role: "user", parentId: A1 },
  [A2]: { id: A2, role: "assistant", parentId: U2, done } } } } });

function page({ screen = [], server = chatOf(A1, true), path = "/c/" + CHAT, onLine = true } = {}) {
  const listeners = {}, docListeners = {}, storage = new Map(), reads = [];
  let reloads = 0, now = 1_000_000;
  const on = (bag) => (type, fn) => { (bag[type] ||= []).push(fn); };
  const element = () => ({
    style: {}, dataset: {}, children: [], setAttribute() {}, addEventListener() {}, appendChild(c) { return c; },
    prepend() {}, remove() {}, querySelector: () => null, querySelectorAll: () => [], closest: () => null,
  });
  const reg = { pushManager: { getSubscription: async () => null }, update: async () => {}, getNotifications: async () => [] };
  const sockets = [];
  class Socket {
    constructor(url) { this.url = url; this.l = {}; sockets.push(this); }
    addEventListener(t, fn) { (this.l[t] ||= []).push(fn); }
    emit(t) { for (const fn of this.l[t] || []) fn({}); }
  }
  class Clock extends Date { static now() { return now; } }
  const sandbox = {
    navigator: {
      userAgent: "Mozilla/5.0 (Linux; Android 14) Chrome/140", onLine, connection: { addEventListener() {} },
      serviceWorker: { controller: null, register: async () => reg, ready: Promise.resolve(reg), getRegistration: async () => reg,
        addEventListener() {}, startMessages() {} },
    },
    PushManager: class {}, Notification: { permission: "default", requestPermission: async () => "default" },
    caches: { has: async () => false, open: async () => ({ match: async () => undefined, put: async () => {}, delete: async () => false }) },
    document: {
      documentElement: {}, body: { appendChild: (c) => c, children: [] }, visibilityState: "visible", createElement: element,
      addEventListener: on(docListeners), getElementById: () => null, querySelector: () => null,
      querySelectorAll: (sel) => (sel.includes("message-") ? screen : []),
    },
    matchMedia: () => ({ matches: false }),
    localStorage: { getItem: (k) => (k === "token" ? "tok" : null), setItem() {}, removeItem() {} },
    history: { state: null, pushState() {}, replaceState() {} },
    sessionStorage: { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)), removeItem: (k) => storage.delete(k) },
    MutationObserver: class { observe() {} disconnect() {} },
    WebSocket: Socket,
    location: { pathname: path, search: "", hash: "", href: "https://chat.example" + path, origin: "https://chat.example",
      reload: () => { reloads += 1; }, replace: () => { reloads += 1; } },
    fetch: async (input, init) => {
      const url = String(input);
      if (url === "/api/v1/chats/" + CHAT) {
        reads.push(init?.headers?.["x-oc-own"]);
        return { ok: true, status: 200, json: async () => server };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
    addEventListener: on(listeners),
    setTimeout: (f, ms) => { const t = setTimeout(f, Math.min(ms, 5)); t.unref(); return t; }, clearTimeout,
    Date: Clock, URL, URLSearchParams, Headers, Request: class {}, Response, crypto: globalThis.crypto, TextEncoder, atob, queueMicrotask, console,
  };
  sandbox.window = sandbox;
  vm.runInNewContext(fs.readFileSync(PUSH, "utf8").replaceAll("__VAPID_PUBLIC_KEY__", "").replaceAll("__FUNCTION_ID__", "web_push"), sandbox);
  const settle = () => new Promise((r) => setTimeout(r, 40));
  const visibility = async (state) => {
    sandbox.document.visibilityState = state;
    for (const fn of docListeners.visibilitychange || []) fn({});
    await settle();
  };
  return {
    away: async (ms) => { await visibility("hidden"); now += ms; await visibility("visible"); },
    pageshow: async (persisted) => { for (const fn of listeners.pageshow || []) fn({ persisted }); await settle(); },
    socketUp: async () => { const s = new sandbox.WebSocket("wss://chat.example/ws/socket.io/?EIO=4"); s.emit("message"); await settle(); return s; },
    tick: (ms) => { now += ms; },
    setScreen: (s) => { screen = s; },
    setServer: (s) => { server = s; },
    get reloads() { return reloads; },
    get reads() { return reads; },
  };
}

const NEW = "aaaaaaaa-0000-4000-8000-0000000000f1", B2 = "aaaaaaaa-0000-4000-8000-0000000000b2";

test("W8 probe: the screen is AHEAD (a send whose save has not landed: unknown to the server) -> no reload, it would drop the message", async () => {
  const p = page({ screen: [shown(A1), shown(NEW, true)], server: chatOf(A1, true) });
  await p.away(60_000);
  assert.equal(p.reads.length, 1);
  assert.equal(p.reloads, 0);
});

test("the screen is ahead and saved, but the server's currentId has not moved yet -> no reload", async () => {
  const server = chatOf(A1, true);
  server.chat.history.messages[NEW] = { id: NEW, role: "user", parentId: A1 };
  const p = page({ screen: [shown(A1), shown(NEW)], server });
  await p.away(60_000);
  assert.equal(p.reloads, 0);
});

test("the screen's last message is on another branch than the server's (the desktop regenerated it) -> reload", async () => {
  const server = chatOf(A2, true);
  server.chat.history.messages[B2] = { id: B2, role: "assistant", parentId: U2, done: true };   // the old reply, now a sibling
  const p = page({ screen: [shown(A1), shown(U2), shown(B2)], server });
  await p.away(60_000);
  assert.equal(p.reloads, 1);
});

test("back from away: the desktop added a turn the screen does not have -> one reload into the server's chat", async () => {
  const p = page({ screen: [shown(A1)], server: chatOf(A2, true) });
  await p.away(60_000);
  assert.deepEqual(p.reads, ["fresh"], "one read of the chat, from the network");
  assert.equal(p.reloads, 1);
});

test("back from away: the screen still runs the reply the server has finished (the stuck spinner) -> reload", async () => {
  const p = page({ screen: [shown(A1), shown(U2), shown(A2, true)], server: chatOf(A2, true) });
  await p.away(60_000);
  assert.equal(p.reloads, 1);
});

test("back from away: the reply is still running on the server too -> no reload (the socket brings the rest)", async () => {
  const p = page({ screen: [shown(A1), shown(U2), shown(A2, true)], server: chatOf(A2, false) });
  await p.away(60_000);
  assert.equal(p.reads.length, 1);
  assert.equal(p.reloads, 0);
});

test("back from away: the screen is the server's chat -> read once, no reload", async () => {
  const p = page({ screen: [shown(A1), shown(U2), shown(A2)], server: chatOf(A2, true) });
  await p.away(60_000);
  assert.equal(p.reads.length, 1);
  assert.equal(p.reloads, 0);
});

test("a glance away (under 3 s) reads nothing", async () => {
  const p = page({ screen: [shown(A1)], server: chatOf(A2, true) });
  await p.away(1_000);
  assert.equal(p.reads.length, 0);
  assert.equal(p.reloads, 0);
});

test("not in a chat, or offline: nothing is read", async () => {
  for (const opts of [{ path: "/" }, { onLine: false }]) {
    const p = page({ screen: [shown(A1)], server: chatOf(A2, true), ...opts });
    await p.away(60_000);
    assert.equal(p.reads.length, 0, JSON.stringify(opts));
    assert.equal(p.reloads, 0);
  }
});

test("a page restored from the back/forward cache is checked like a return to the front", async () => {
  const p = page({ screen: [shown(A1)], server: chatOf(A2, true) });
  await p.pageshow(false);
  assert.equal(p.reads.length, 0, "a normal load is not a restore");
  await p.pageshow(true);
  assert.equal(p.reloads, 1);
});

test("the socket reconnecting (not its first connect) checks the chat: events sent while it was down are lost", async () => {
  const p = page({ screen: [shown(A1)], server: chatOf(A2, true) });
  const first = await p.socketUp();
  assert.equal(p.reads.length, 0, "the page's first connect is its load: Open WebUI reads the chat itself");
  first.emit("close");
  await p.socketUp();
  assert.equal(p.reloads, 1);
});

test("no reload loop: a second stale check within 30 s of the last reload only reads", async () => {
  const p = page({ screen: [shown(A1)], server: chatOf(A2, true) });
  await p.away(60_000);
  assert.equal(p.reloads, 1);
  p.tick(10_000);   // the reload did not take (the same page): still stale
  await p.away(5_000);
  assert.equal(p.reloads, 1);
  p.tick(40_000);
  await p.away(5_000);
  assert.equal(p.reloads, 2);
});
