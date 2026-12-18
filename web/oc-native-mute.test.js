import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash, webcrypto } from "node:crypto";
import vm from "node:vm";

const source = readFileSync(new URL("oc-sw.js", import.meta.url), "utf8");
const snippet = source.slice(source.indexOf("const CHAT_LAYOUT ="), source.indexOf("async function cacheFirst"));
const site = "R&&!I&&((V()?.notificationSound";
const digest = s => createHash("sha256").update(s).digest("hex");
async function render({version="0.14.3", bytes=site, expected=bytes, integrity=""}={}) {
  const errors = [];
  const w = {
    VERSION_PATH:"/api/version", LIE_FI_MS:5000, AbortSignal, HEX:16, BYTE_DIGITS:2, Headers, Response, crypto:webcrypto, TextDecoder,
    fetch: async url => { assert.equal(url,"/api/version"); return Response.json({version}); },
    console:{error:(...args)=>errors.push(args)},
  };
  vm.runInNewContext(snippet.replace(/"[0-9a-f]{64}"/, JSON.stringify(digest(expected))), w);
  const original = new Response(bytes,{headers:{"content-security-policy":"default-src 'self'",etag:"original"}});
  const r = await w.chatLayout({integrity},original);
  assert.equal(r.headers.get("content-security-policy"),"default-src 'self'");
  return {r,original,errors};
}

test("the one layout guard uses the event chat and stock user, never caches modified bytes",async()=>{
  const {r,original,errors}=await render();
  assert.match(await r.text(),/ocNativeChatMuted.*t.chat_id,E\(\)\?\.id/);
  assert.equal(r.headers.get("cache-control"),"no-store");
  assert.equal(r.headers.has("etag"),false);
  assert.equal(await original.text(),site);
  assert.deepEqual(errors,[]);
});

for (const [label,options] of Object.entries({
  version:{version:"0.14.4"}, hash:{expected:"wrong"}, absent:{bytes:"other"},
  duplicate:{bytes:site+site}, integrity:{integrity:"sha256-pinned"},
})) test(label+" mismatch loudly returns the unmodified stock response",async()=>{
  const {r,original,errors}=await render(options);
  assert.equal(r,original);
  assert.equal(await original.text(),options.bytes??site);
  assert.equal(errors.length,1);
});

const page = readFileSync(new URL("oc-push.js",import.meta.url),"utf8");
const pick = (a,b) => page.slice(page.indexOf(a),page.indexOf(b,page.indexOf(a)));
function pageGuard() {
  const requests=[];
  let owner="A";
  const context = {
    CHATS:"mutes", FOLDERS:"folder_mutes", FOLDER_LIST_PAGE:10, OWN_FRESH:"fresh",
    identity:()=>({user:owner}),current:a=>a.user===owner,
    check:a=>{if (a.user!==owner) throw Error("switched");},
    validate:async a=>context.check(a),parse:JSON.parse,
    loadState:async()=>({mutes:'{"direct":0,"expired":1}',folder_mutes:'{"ancestor":0}'}),
    call:async path=>{
      requests.push(path);
      if(path==="/api/v1/folders/") return [{id:"child",parent_id:"ancestor"},{id:"other"}];
      assert.match(path,/^\/api\/v1\/chats\/folder\/child\/list/);
      return path.endsWith("=1")?Array(10).fill({id:"different"}):[{id:"nested"}];
    },
  };
  vm.runInNewContext(pick("const muteDeadline","const until =")+pick("async function nativeChatMuted","if (PUSH) window.ocNativeChatMuted"),context);
  return {requests,muted:context.nativeChatMuted,switchUser:()=>{owner="B";}};
}
test("event ID and fresh ancestor membership determine the alert, not title or current chat",async()=>{
  const {requests,muted}=pageGuard();
  assert.equal(await muted("direct","A"),true);
  assert.deepEqual(requests,[]);
  assert.equal(await muted("nested","A"),true);
  assert.equal(await muted("unmuted","A"),false);
  assert.equal(await muted("expired","A"),false);
});
test("a different user's preferences never apply; discard the old user's delayed alert",async()=>{
  const {requests,muted,switchUser}=pageGuard();
  assert.equal(await muted("direct","B"),false);
  assert.deepEqual(requests,[]);
  const pending=muted("unmuted","A");
  switchUser();
  assert.equal(await pending,true);
});
