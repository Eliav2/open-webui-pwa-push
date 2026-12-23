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
// The page's guard and what it holds, run as the page has them: the held mutes and folders, the chat -> folder map
// (lightFolders, folderKnown), the stock sidebar's fetches it learns from, and nativeChatMuted. `hang`: every request of
// ours never answers. requests: the requests made while the guard decided (the stock sidebar's own are not counted).
const ORIGIN = "https://chat.eliav.app";
function pageGuard({hang=false, mutes={mutes:{direct:0,expired:1},folder_mutes:{ancestor:0}}, folders={}, open={chat:"",folder:null}}={}) {
  const requests=[];
  let owner="A", counting=false;
  const never = () => new Promise(() => {});
  const lists = new Map();   // folder -> the chats the stock sidebar gets for it
  const chatHome = new Map();   // chat -> its folder, as a read of the chat says
  const context = {
    CHATS:"mutes", FOLDERS:"folder_mutes", FOLDER_LIST_PAGE:10, FOLDER_LIST_PAGES:5, OWN_FRESH:"fresh", OWN_KEPT:"1", PUSH:true, GET:"GET",
    URL, Request, Response, Headers, Date, Promise, Map, Set, Object, Array, JSON,
    location:{href:ORIGIN+"/", origin:ORIGIN},
    identity:()=>({user:owner}),current:a=>a.user===owner,
    check:a=>{if (a.user!==owner) throw Error("switched");},
    validate:async a=>context.check(a),parse:JSON.parse,
    loadFolders:async()=>{},
    loadState:async()=>{ if (counting) requests.push("state"); if (hang) return never();
      return {mutes:JSON.stringify(context.__get().mutes?.mutes ?? {}),folder_mutes:JSON.stringify(context.__get().mutes?.folder_mutes ?? {})}; },
    call:async path=>{
      if (counting) requests.push(path);
      if (hang) return never();
      if (path==="/api/v1/folders/") return Object.values(context.__get().folders);
      const read = path.match(/^\/api\/v1\/chats\/([^/?]+)$/);
      if (read) return {id:read[1], folder_id:chatHome.get(read[1]) ?? null};
      const m = path.match(/^\/api\/v1\/chats\/folder\/([^/]+)\/list\?page=(\d+)/);
      const all = lists.get(decodeURIComponent(m[1])) || [];
      return all.slice((m[2]-1)*10, m[2]*10).map(id=>({id}));
    },
  };
  context.window = { fetch: async (input, init) => {
    const url = new URL(String(input), ORIGIN);
    if (counting) requests.push(url.pathname);
    if (hang) return never();
    const m = url.pathname.match(/^\/api\/v1\/chats\/folder\/([^/]+)\/list$/);
    if (m) { const p = +url.searchParams.get("page") || 1; return Response.json((lists.get(m[1])||[]).slice((p-1)*10,p*10).map(id=>({id}))); }
    const fp = url.pathname.match(/^\/api\/v1\/folders\/([^/]+)\/shared\/chats$/);
    if (fp) return Response.json({chats:(lists.get(fp[1])||[]).map(id=>({id})), folder_permission:"write"});
    const mv = url.pathname.match(/^\/api\/v1\/chats\/([^/]+)\/folder$/);
    if (mv) return Response.json({id:mv[1], folder_id:JSON.parse(init.body).folder_id});
    return new Response("{}");
  } };
  context.window.ocFetchLayer = (layer) => { context.window.fetch = layer(context.window.fetch); };
  vm.runInNewContext(
    "let mutes = null, folders = {}, chatFolder = {chat:'',folder:null};" +
    pick("const muteDeadline","// Open WebUI navigates") + pick("async function loadFolder(","// Is `chat` in `folder` now?") +
    pick("  const lightFolders","if (PUSH) window.ocNativeChatMuted") +
    ";this.__set=(m,f,c)=>{mutes=m;folders=f;chatFolder=c;};this.__get=()=>({mutes,folders});", context);
  context.__set(mutes, folders, open);
  // The stock sidebar opening a folder: its chat list, page by page, through the page's fetch.
  const sidebar = async (folder, chats) => {
    lists.set(folder, chats);
    for (let p = 1; (p-1)*10 < chats.length; p++) await (await context.window.fetch("/api/v1/chats/folder/"+folder+"/list?page="+p)).json();
  };
  // Open WebUI 0.14.3's folder page (a folder's name clicked): its chats, in {chats: [...]}.
  const folderPage = async (folder, chats) => {
    lists.set(folder, chats);
    await (await context.window.fetch("/api/v1/folders/"+folder+"/shared/chats?page=1&sort_by=updated_at&sort_dir=desc&workspace=true")).json();
  };
  // The page opening a chat (chatPage -> loadFolder), then another one.
  const visit = async (chat, folder) => { chatHome.set(chat, folder); await context.loadFolder(chat); };
  const move = async (chat, folder) =>
    (await context.window.fetch("/api/v1/chats/"+chat+"/folder", {method:"POST", body:JSON.stringify({folder_id:folder})})).json();
  const muted = async (chat, user) => {
    counting = true;
    // Decided at once, or not: a guard still waiting after the queued work ran is waiting on a request.
    const turn = new Promise(r => setImmediate(() => r("still waiting")));
    try { return await Promise.race([context.nativeChatMuted(chat, user), turn]); }
    finally { counting = false; }
  };
  const settle = () => new Promise(r => setImmediate(r));
  return {requests,muted,sidebar,folderPage,visit,move,settle,switchUser:()=>{owner="B";},forget:()=>context.__set(null, folders, open)};
}
const tree = {child:{id:"child",parent_id:"ancestor"},ancestor:{id:"ancestor",parent_id:null},other:{id:"other",parent_id:null}};

test("a request that never answers does not hold the stock alert back",async()=>{
  const g=pageGuard({hang:true, folders:tree});
  assert.equal(await g.muted("unmuted","A"),false);
  assert.equal(await g.muted("direct","A"),true);
  g.forget();   // mutes not read yet: the stock alert, not a wait
  assert.equal(await g.muted("direct","A"),false);
  assert.deepEqual(g.requests,[]);
});
test("a muted folder of 300 chats and an unmuted chat: no request",async()=>{
  const big = Array.from({length:300},(_,i)=>"in-big-"+i);
  const g=pageGuard({mutes:{mutes:{},folder_mutes:{big:0}}, folders:{big:{id:"big",parent_id:null}}});
  await g.sidebar("big", big);
  await g.settle();
  assert.equal(await g.muted("unmuted","A"),false);
  assert.equal(await g.muted("in-big-299","A"),true);
  assert.deepEqual(g.requests,[]);
});
test("the event chat, its folder and the folders above it decide, not the open chat",async()=>{
  const g=pageGuard({folders:tree, open:{chat:"open-one",folder:"ancestor"}});
  await g.sidebar("child", ["nested"]);
  await g.settle();
  assert.equal(await g.muted("direct","A"),true);
  assert.equal(await g.muted("nested","A"),true);    // child is inside the muted ancestor
  assert.equal(await g.muted("open-one","A"),true);  // the open chat's folder is held
  assert.equal(await g.muted("unmuted","A"),false);
  assert.equal(await g.muted("expired","A"),false);
  assert.equal(await g.muted("unknown-folder","A"),false);   // folder not known: fail open
  await g.move("nested", "other");
  await g.settle();
  assert.equal(await g.muted("nested","A"),false);   // moved out by the stock sidebar
  assert.deepEqual(g.requests,[]);
});
test("a folder loop ends",async()=>{
  const g=pageGuard({mutes:{mutes:{},folder_mutes:{}}, folders:{x:{id:"x",parent_id:"y"},y:{id:"y",parent_id:"x"}}, open:{chat:"c",folder:"x"}});
  assert.equal(await g.muted("c","A"),false);
});
test("a different user's preferences never apply",async()=>{
  const g=pageGuard();
  assert.equal(await g.muted("direct","B"),false);
  g.switchUser();
  assert.equal(await g.muted("direct","A"),false);
  assert.deepEqual(g.requests,[]);
});

test("the 0.14.3 folder page's chat list says which folder its chats are in",async()=>{
  const g=pageGuard({folders:tree});
  await g.folderPage("child", ["paged"]);
  await g.settle();
  assert.equal(await g.muted("paged","A"),true);
  assert.deepEqual(g.requests,[]);
});
test("a chat opened and then left keeps its folder",async()=>{
  const g=pageGuard({folders:tree});
  await g.visit("visited", "child");
  await g.visit("elsewhere", null);
  assert.equal(await g.muted("visited","A"),true);
  assert.equal(await g.muted("elsewhere","A"),false);
  assert.deepEqual(g.requests,[]);
});
