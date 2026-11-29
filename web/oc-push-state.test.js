// node --test web/oc-push-state.test.js: the page script's state (devices, mutes) lives in the user's Open WebUI settings. Every
// write reads that state first, and the worker keeps the settings read (kept copy at once, refreshed behind): a kept copy
// without a mute written a moment before was written back over it (Mute stopped working on Open WebUI 0.13.5, 2026-11-29).
// The read before a write is marked OWN_FRESH, which the worker answers from the network alone; a read only to show the
// state is marked OWN_KEPT, which it answers network-first.
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import vm from "node:vm";

const SRC = fs.readFileSync(process.env.OC_PUSH || new URL("oc-push.js", import.meta.url), "utf8");
const CHAT = "12345678", OTHER = "87654321";
const SETTINGS = "/api/v1/users/user/settings", KEY = "web_push:web_push";
const OWN = "x-oc-own";

function page() {
  const local = new Map([["token", "user-token"]]);
  const calls = [];   // {path, method, own, body}
  // The service worker's answer to the page's state read: the state as the server has it NOW.
  const server = { state: { subscriptions: "[]", mutes: JSON.stringify({ [OTHER]: 0 }) } };
  const fetch = async (url, init = {}) => {
    const path = String(url);
    const headers = new Headers(init.headers || {});
    calls.push({ path, method: init.method || "GET", own: headers.get(OWN), body: init.body ? JSON.parse(init.body) : null });
    if (path === SETTINGS) return new Response(JSON.stringify({ [KEY]: server.state }), { status: 200 });
    if (path === SETTINGS + "/update") {
      server.state = JSON.parse(init.body)[KEY];
      return new Response("{}", { status: 200 });
    }
    return new Response("{}", { status: 200 });
  };
  const element = () => ({
    style: {}, dataset: {}, children: [], setAttribute() {}, addEventListener() {}, appendChild(c) { return c; },
    prepend() {}, remove() {}, querySelector: () => null, querySelectorAll: () => [], closest: () => null,
  });
  const reg = {
    pushManager: { getSubscription: async () => null, subscribe: async () => { throw new Error("not in this test"); } },
    update: async () => {}, getNotifications: async () => [],
  };
  const location = { pathname: "/c/" + CHAT, search: "", hash: "", origin: "https://chat.example", href: "https://chat.example/c/" + CHAT, reload() {}, replace() {} };
  const sandbox = {
    navigator: {
      userAgent: "Mozilla/5.0 (Linux; Android 14) Chrome/140", onLine: true, maxTouchPoints: 5,
      serviceWorker: { register: async () => reg, ready: Promise.resolve(reg), getRegistration: async () => reg, addEventListener() {}, startMessages() {}, controller: null },
    },
    PushManager: class {}, Notification: { permission: "default", requestPermission: async () => "default" },
    matchMedia: () => ({ matches: false }),
    localStorage: { getItem: (k) => local.get(k) ?? null, setItem: (k, v) => local.set(k, v), removeItem: (k) => local.delete(k) },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    document: { documentElement: {}, body: { appendChild: (c) => c, children: [] }, visibilityState: "visible", createElement: element,
      addEventListener() {}, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
    history: { state: null, pushState() {}, replaceState() {} },
    location, fetch,
    caches: { has: async () => false, open: async () => ({ match: async () => undefined, put: async () => {}, delete: async () => false }) },
    MutationObserver: class { observe() {} disconnect() {} }, WebSocket: class {}, addEventListener() {},
    setTimeout: (f, ms) => { const t = setTimeout(f, ms); t.unref(); return t; }, clearTimeout,
    URL, URLSearchParams, Headers, Request: class {}, Response, crypto, queueMicrotask, console,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(SRC.replaceAll("__VAPID_PUBLIC_KEY__", "test-vapid-public-key").replaceAll("__FUNCTION_ID__", "web_push"), sandbox);
  return { sandbox, calls, server };
}

test("a mute write reads the state fresh first (OWN_FRESH), and keeps what the server has", async () => {
  const p = page();
  await p.sandbox.ocPushReady;
  p.calls.length = 0;
  await p.sandbox.ocPushMute(0, CHAT);
  const read = p.calls.find((c) => c.path === SETTINGS && c.method === "GET");
  assert.equal(read.own, "fresh", "the read before a write must not be answered from a kept copy");
  const written = JSON.parse(p.server.state.mutes);
  assert.deepEqual(written, { [OTHER]: 0, [CHAT]: 0 }, "the mute the server had stays beside the new one");
});

test("the read that only shows the state (the bell) is marked OWN_KEPT: network-first at the worker, never OWN_FRESH", async () => {
  const p = page();
  await p.sandbox.ocPushReady;
  const reads = p.calls.filter((c) => c.path === SETTINGS && c.method === "GET");
  assert.ok(reads.length > 0);
  assert.ok(reads.every((c) => c.own === "1"), JSON.stringify(reads.map((c) => c.own)));
});
