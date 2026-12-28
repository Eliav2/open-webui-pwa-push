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
// The places in Open WebUI 0.14.3's build (Chat.svelte loadChat and refreshChat), around what the tests drive.
const LOAD = "sa=ae??Rt??await(Qt??bi(Tt(),lt,w)).catch(Vt=>", SHOWN = "Jr=Rt?{...e(Ce),messages:{...e(Ce).messages}}:null,Rt&&Ao(),";
const MEMORY = "Rt=ye&&!V()[lt]?.length?Of(lt):null;jf.delete(lt);const Qt=null;";
const SAME = "if(ke&&Jr&&!e(la)&&!e(gs)&&_o(e(Ce),Jr)){await br(ye,ke);return}";
const MERGED = SAME + "Ml(ke.chat.history,ae),await vi(w,!1)}catch";
const SUBMIT = "Do=async(w,{_raw:ae=!1,bridge:ye=null}={})=>{";
const BYTES = `import"./x.js";const ${MEMORY}const ${LOAD}0);${SHOWN}done;try{${MERGED}{}${SUBMIT}}`;

// loadChat as served, from what it takes out of Open WebUI's memory to the chat it goes on with: runs it, gives [that chat, the memory's].
const modules = new WeakMap();
async function loads(w) {
  const js = await (await served()).r.text();
  const at = js.indexOf("ocInitial="), load = js.slice(at, js.indexOf(".catch(Vt=>", at));
  if (!modules.has(w.jf)) modules.set(w.jf, vm.runInNewContext(js.slice(0, js.indexOf('import"./x.js"')) +
    "({ocSideLoads,ocSideRead})", w));
  return vm.runInNewContext("(async()=>{const " + load + ";return[sa,Rt]})()", {
    ye: true, V: () => ({}), lt: "chat", w: new AbortController().signal, Tt: () => "t", ae: null, ...w, ...modules.get(w.jf) });
}

const SHOW = "Vt=>e(Ce).messages[Vt]&&qi({id:Vt},!1,!1)";

async function served({ version = "0.14.3", bytes = BYTES, expected = bytes } = {}) {
  const errors = [];
  const w = { VERSION_PATH: "/api/version", LIE_FI_MS: 5000, AbortSignal, HEX: 16, BYTE_DIGITS: 2, Headers, Response, crypto: webcrypto, TextDecoder,
    fetch: async () => Response.json({ version }), console: { error: (...a) => errors.push(a) } };
  const at = snippet.indexOf("const SUBMIT ");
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
  assert.ok(js.includes("(V()[lt]?.length||de())&&window.ocKeptChat?.(Vt)?bi(Tt(),lt,w):Vt"), "queued messages and a chat in a panel's tab wait for the server's copy");
  assert.ok(js.includes("Jr=Rt&&sa===Rt||window.ocKeptChat?.(sa)?{"));
  assert.ok(js.includes("Jr?(window.ocChatRefresh?.(lt),Ao()):(ae&&zs(),window.ocChatCurrent?.(lt," + SHOW + ")),"), "at the bottom: follows");
  assert.ok(js.includes("await vi(w,!1),window.ocChatCurrent?.(w," + SHOW + ")}catch"));
  assert.equal(r.headers.get("cache-control"), "no-store");
  assert.equal(r.headers.has("etag"), false);
});

test("ELI-732: a tab beside does not start from a copy in Open WebUI's memory that is not the server's; the page's own chat does", async () => {
  const run = async (beside, old) => (await loads({ window: { ocOldCopy: old === undefined ? undefined : () => old },
    Of: () => "memory", jf: new Map(), de: () => beside, bi: async () => "read" }))[1];
  assert.equal(await run(true, true), null);
  assert.equal(await run(true, false), "memory");
  assert.equal(await run(true, undefined), "memory", "no page script");
  assert.equal(await run(false, true), "memory", "marked, and swapped");
});

test("ELI-733: a tab beside starts from the server's copy, and from Open WebUI's memory only when there is none; the page's own chat as before", async () => {
  const js = await (await served()).r.text();
  const kept = js.slice(js.indexOf("Jr=Rt") + 3, js.indexOf("?{...e(Ce)"));
  const run = async ({ beside = true, memory = "memory", server, script = true, given = null }) => {
    let asked = 0;
    const window = script ? { ocServersCopy: async (id, read) => { await read(); return server; } } : {};
    const [sa, Rt] = await loads({ window, ae: given, Of: () => memory, jf: new Map(), de: () => beside, bi: async () => { asked++; return "read"; } });
    return [sa, !!vm.runInNewContext(kept, { window, sa, Rt }), asked];
  };
  assert.deepEqual(await run({ server: "server" }), ["server", false, 1], "the server's: shown as current, no second read");
  assert.deepEqual(await run({ server: null }), ["memory", true, 1], "none: the memory's, and asked again");
  assert.deepEqual(await run({ script: false }), ["memory", true, 0], "no page script");
  assert.deepEqual(await run({ beside: false, server: "server" }), ["memory", true, 0], "the page's own chat");
  assert.deepEqual(await run({ memory: null }), ["read", false, 1]);
  assert.deepEqual(await run({ memory: null, given: "given" }), ["given", false, 0]);
});

// Each load runs the patched Chat.svelte expression, with one shared Open WebUI cache.
function views() {
  const jf = new Map([["chat", "old"]]), window = {};
  const open = (beside, w = new AbortController().signal) => loads({ jf, window, w, Of: id => jf.get(id), de: () => beside, bi: async () => "fresh" });
  const start = async () => {
    const entered = Promise.withResolvers(), reply = Promise.withResolvers(), controller = new AbortController();
    window.ocServersCopy = () => { entered.resolve(); return reply.promise; };
    const result = open(true, controller.signal);
    await Promise.race([entered.promise, result.then(() => assert.fail("no wait"))]);
    return { result, finish: reply.resolve, leave: () => controller.abort() };
  };
  return { jf, start, open, window };
}

test("ELI-733: the main view cannot take the waiting side tab's old fallback", async () => {
  const { start, open } = views();
  const side = await start();
  assert.equal((await open(false))[0], "fresh");
  side.finish(null);
  assert.equal((await side.result)[0], "old");
});

test("ELI-733: a newer copy wins on failure and survives cancellation", async () => {
  for (const leave of [false, true]) {
    const { start, jf } = views();
    const side = await start();
    jf.set("chat", "new");
    if (leave) side.leave();
    side.finish(null);
    const [shown, refresh] = await side.result;
    if (!leave) assert.deepEqual([shown, refresh], ["new", "new"]);
    assert.equal(jf.get("chat"), "new");
  }
});

test("ELI-733: leave after 300 ms and reopen offline before the cancelled read settles", async () => {
  const { start, open, window, jf } = views();
  const side = await start();
  await new Promise(ok => setTimeout(ok, 300));
  assert.equal(jf.has("chat"), false);
  side.leave();
  assert.equal(jf.get("chat"), "old");
  window.ocServersCopy = async () => null;
  assert.equal((await open(true))[0], "old");
  side.finish(null);
  await side.result;
  assert.equal(jf.has("chat"), false, "late cleanup cannot restore the old copy again");
});

test("ELI-733: two side tabs can wait; one leaving does not expose or lose the other's fallback", async () => {
  const { start, jf } = views();
  const first = await start(), second = await start();
  first.leave();
  first.finish(null);
  await first.result;
  assert.equal(jf.has("chat"), false);
  second.finish(null);
  assert.equal((await second.result)[0], "old");
});

test("ELI-733: the last waiter keeps the newer fallback taken by another side tab", async () => {
  const { start, jf } = views();
  const first = await start();
  jf.set("chat", "new");
  const second = await start();
  second.leave();
  second.finish(null);
  await second.result;
  first.finish(null);
  assert.equal((await first.result)[0], "new");
});

test("ELI-733: only cancellation restores a private fallback to empty memory", async () => {
  const run = async ({ beside = true, given = null, script = true, during = () => {} }) => {
    const controller = new AbortController(), signal = controller.signal, jf = new Map([["chat", "memory"]]);
    let waiting;
    const ocServersCopy = async () => { waiting = jf.get("chat"); during(jf, controller); return null; };
    await loads({ window: script ? { ocServersCopy } : {}, ae: given, Of: (id) => jf.get(id), jf, w: signal, de: () => beside, bi: async () => "read" });
    return [waiting, jf.get("chat")];
  };
  assert.deepEqual(await run({}), [undefined, undefined]);
  assert.deepEqual(await run({ during: (_m, s) => { s.abort(); } }), [undefined, "memory"], "left");
  assert.deepEqual(await run({ during: (m) => m.set("chat", "newer") }), [undefined, "newer"], "put there meanwhile, by the page's own view");
  for (const at of [{ beside: false }, { given: "given" }, { script: false }]) assert.deepEqual(await run(at), [undefined, undefined], "at the start: " + JSON.stringify(at));
});

test("a branch picked on the kept copy: the server's copy is loaded whole all the same, not only its messages merged in", async () => {
  const js = await (await served()).r.text();
  const at = js.indexOf("if(ke&&Jr&&"), refresh = js.slice(at, js.indexOf("Ml(ke.chat", at));
  const run = async (picked, now, cached) => {
    let whole = false;
    const w = { window: { ocChatPicked: picked === undefined ? undefined : () => picked }, ke: {}, Jr: cached, la: false, gs: false, Ce: now, w: "chat", ye: 0,
      e: (x) => x, _o: (a, b) => JSON.stringify(a) === JSON.stringify(b), br: async () => { whole = true; } };
    await vm.runInNewContext("(async()=>{" + refresh + "})()", w);
    return whole;
  };
  const cached = { currentId: "a", messages: { a: 1, b: 2 } }, picked = { ...cached, currentId: "b" };
  assert.equal(await run(undefined, cached, cached), true);
  assert.equal(await run(false, picked, cached), false, "Open WebUI's own: a branch it was asked to show");
  assert.equal(await run(true, picked, cached), true);
  assert.equal(await run(true, { ...picked, messages: { a: 1, b: 3 } }, cached), false, "something came in meanwhile: merged");
});

test("a send asks first: held, Open WebUI's draft of it is kept; what is not sent stays, what goes takes the draft along", async () => {
  const js = await (await served()).r.text();
  const submit = js.slice(js.indexOf("Do=async("));
  let calls, box, chat;
  const run = (answer, text = "text", inBox = "text") => {
    calls = [];
    box = inBox;
    chat = "chat";
    const w = { window: { ocHoldSend: answer === undefined ? undefined : (id, content) => { calls.push(["asked", id, content()]); return answer; } },
      d: () => chat, Mr: () => box, Ka: () => [1], Nd: () => ({ prompt: box, files: [1] }), fl: (draft, ...a) => calls.push(["kept", draft.prompt, ...a]),
      pu: (c) => calls.push(["dropped", c]), Gt: () => ({ setText: (t) => { box = t; } }) };
    vm.runInNewContext("var Do;" + submit.slice(0, submit.lastIndexOf("}")) + "return 'sent'}", w);
    return w.Do(text);
  };
  const asked = ["asked", "chat", JSON.stringify(["text", 1])], kept = ["kept", "text", "chat", false];
  assert.equal(await run(undefined), "sent");
  assert.equal(await run(null), "sent");
  assert.deepEqual(calls, [asked]);
  assert.equal(await run(Promise.resolve(true)), "sent");
  assert.deepEqual(calls, [asked, kept, ["dropped", "chat"]]);
  assert.equal((await run(Promise.resolve(false))).status, "rejected");
  assert.deepEqual(calls, [asked, kept]);
  assert.equal(box, "text");
  // Spoken in a voice call: the text is in no box.
  assert.equal((await run(Promise.resolve(false), "spoken", "")).status, "rejected");
  assert.deepEqual(calls.at(-1), ["kept", "spoken", "chat", false], "the chat's draft meanwhile");
  assert.equal(box, "spoken", "not sent: in the box");
  let answer;
  const later = () => new Promise((ok) => { answer = ok; });
  let sent = run(later(), "spoken", "");
  box = "typed";
  answer(false);
  await sent;
  assert.equal(box, "typed\nspoken", "after what was typed meanwhile");
  sent = run(later(), "spoken", "");
  chat = "another";
  answer(false);
  await sent;
  assert.equal(box, "", "never in another chat's box");
  sent = run(later());
  box = "";
  answer(false);
  await sent;
  assert.equal(box, "", "a typed text the person deleted stays deleted");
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
