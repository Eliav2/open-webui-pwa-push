// node --test web/oc-chat-view.test.js: Open WebUI's chat view as the worker serves it (oc-sw.js CHAT_VIEW, ELI-364): a kept
// copy takes the road Open WebUI has for a chat in its own memory: shown at once, the server asked again, the answer
// swapped in. Pinned to one build (version and hash); any other is served as it is, and the chat then waits for the network.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash, webcrypto } from "node:crypto";
import vm from "node:vm";

const source = readFileSync(new URL("oc-sw.js", import.meta.url), "utf8");
const snippet = source.slice(source.indexOf("const CHAT_LAYOUT ="), source.indexOf("async function cacheFirst"));
const digest = (s) => createHash("sha256").update(s).digest("hex");
// The three places in Open WebUI 0.14.3's build (Chat.svelte loadChat and refreshChat), around what the tests drive.
const LOAD = "await(Qt??bi(Tt(),lt,w)).catch(Vt=>", SHOWN = "Jr=Rt?{...e(Ce),messages:{...e(Ce).messages}}:null,Rt&&Ao(),";
const MERGED = "Ml(ke.chat.history,ae),await vi(w,!1)}catch";
const BYTES = `import"./x.js";const load=${LOAD}0);${SHOWN}done;try{${MERGED}{}`;

async function served({ version = "0.14.3", bytes = BYTES, expected = bytes } = {}) {
  const errors = [];
  const w = { VERSION_PATH: "/api/version", LIE_FI_MS: 5000, AbortSignal, HEX: 16, BYTE_DIGITS: 2, Headers, Response, crypto: webcrypto, TextDecoder,
    fetch: async () => Response.json({ version }), console: { error: (...a) => errors.push(a) } };
  const at = snippet.indexOf("const CHAT_VIEW ");
  assert.ok(at > 0, "the worker has a chat view to serve");
  vm.runInNewContext(snippet.slice(0, at) + snippet.slice(at).replace(/"[0-9a-f]{64}"/, JSON.stringify(digest(expected))), w);
  const original = new Response(bytes, { headers: { "content-type": "text/javascript", etag: "o" } });
  return { r: await w.chatView({ integrity: "" }, original), original, errors };
}

test("the chat view says it swaps kept copies, asks for a queued chat again, and tells when the server's copy is shown", async () => {
  const { r, errors } = await served();
  const js = await r.text();
  assert.deepEqual(errors, []);
  assert.ok(js.startsWith("window.ocChatFromKept=!0;"));
  assert.ok(js.includes("V()[lt]?.length&&window.ocKeptChat?.(Vt)?bi(Tt(),lt,w):Vt"), "queued messages wait for the server's copy");
  assert.ok(js.includes("Jr=Rt||window.ocKeptChat?.(sa)?{"));
  assert.ok(js.includes("Jr?(window.ocChatRefresh?.(lt),Ao()):(ae&&zs(),window.ocChatCurrent?.(lt)),"), "at the bottom: follows");
  assert.ok(js.includes("await vi(w,!1),window.ocChatCurrent?.(w)}catch"));
  assert.equal(r.headers.get("cache-control"), "no-store");
  assert.equal(r.headers.has("etag"), false);
});

for (const [why, options] of Object.entries({
  "another version": { version: "0.14.4" }, "another build": { expected: "other" },
  "a place missing": { bytes: BYTES.replace(MERGED, "") }, "a place twice": { bytes: BYTES + SHOWN },
})) test(why + ": the stock chat view, said on the console", async () => {
  const { r, original, errors } = await served(options);
  assert.equal(r, original);
  assert.equal(errors.length, 1);
});

test("the message list grows by what came in, instead of dropping as many at its top (the reader's lines would move)", async () => {
  const site = "Q=W!==ft;ft=W,Q?(cancelAnimationFrame(nt)", bytes = "const " + site + "):0";
  const w = { VERSION_PATH: "/api/version", LIE_FI_MS: 5000, AbortSignal, HEX: 16, BYTE_DIGITS: 2, Headers, Response, crypto: webcrypto, TextDecoder,
    fetch: async () => Response.json({ version: "0.14.3" }), console };
  const at = snippet.indexOf("const CHAT_MESSAGES ");
  assert.ok(at > 0);
  vm.runInNewContext(snippet.slice(0, at) + snippet.slice(at).replace(/"[0-9a-f]{64}"/, JSON.stringify(digest(bytes))), w);
  const js = await (await w.chatMessages({ integrity: "" }, new Response(bytes))).text();
  assert.ok(js.includes("Q=W!==ft;Q&&ye(window.ocShownCount?.(i().messages,ft,W,ye())??ye()),ft=W,Q?("), js);
});
