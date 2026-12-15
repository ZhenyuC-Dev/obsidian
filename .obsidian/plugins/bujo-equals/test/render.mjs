// Render harness for bujo-equals: runs a SEPARATE Obsidian instance (own
// --user-data-dir + CDP port) on a throwaway test vault, drives it, screenshots.
// Usage: node render.mjs <outDir>
import { execSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const OUT = path.resolve(process.argv[2] || "/tmp/bujo-equals-render");
const PORT = 9333;
const PLUGINS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const root = path.join(OUT, "env"), vault = path.join(root, "vault"), ud = path.join(root, "userdata");
fs.rmSync(root, { recursive: true, force: true });
for (const p of ["better-bujo", "bujo-equals"]) {
  const dst = path.join(vault, ".obsidian/plugins", p);
  fs.mkdirSync(dst, { recursive: true });
  for (const f of ["main.js", "manifest.json", "styles.css", "data.json"])
    if (fs.existsSync(path.join(PLUGINS, p, f))) fs.copyFileSync(path.join(PLUGINS, p, f), path.join(dst, f));
}
fs.writeFileSync(path.join(vault, ".obsidian/community-plugins.json"), JSON.stringify(["better-bujo", "bujo-equals"]));
fs.writeFileSync(path.join(vault, "test.md"),
  "- something\n- = something else\n- o open item\n\t- o nested o\n- oops not o\n- something\n- [ ] task\n\t- = nested eq\n- = \n- last\n\nparagraph above\n- = right after paragraph\n");
fs.mkdirSync(ud, { recursive: true });
fs.writeFileSync(path.join(ud, "obsidian.json"),
  JSON.stringify({ vaults: { bbetest0000000001: { path: vault, ts: Date.now(), open: true } } }));

const proc = spawn("/Applications/Obsidian.app/Contents/MacOS/Obsidian",
  ["--user-data-dir=" + ud, "--remote-debugging-port=" + PORT], { stdio: "ignore" });
let result0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let target;
for (let i = 0; i < 60 && !target; i++) {
  await sleep(500);
  try {
    const list = await (await fetch("http://127.0.0.1:" + PORT + "/json")).json();
    target = list.find((t) => t.type === "page" && /index\.html/.test(t.url));
  } catch {}
}
if (!target) { proc.kill(); throw new Error("Obsidian CDP target not found"); }

const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0; const pending = new Map();
ws.onmessage = (m) => { const d = JSON.parse(m.data); if (pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); } };
const cdp = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (expr) => { const r = await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails)); return r.result?.result?.value; };
const shot = async (name) => { const r = await cdp("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(OUT, name + ".png"), Buffer.from(r.result.data, "base64")); };
const key = async (k, code, kc) => { await sleep(150); for (const type of ["keyDown", "keyUp"])
  await cdp("Input.dispatchKeyEvent", { type, key: k, code, windowsVirtualKeyCode: kc, ...(type === "keyDown" && k === "Enter" ? { text: "\r" } : {}) }); };

for (let i = 0; i < 40; i++) { if (await ev("!!(window.app && app.workspace && app.workspace.layoutReady)")) break; await sleep(500); }
result0 = await ev("(async()=>{await app.plugins.setEnable(true);await app.plugins.loadManifests();const r=[];for(const p of ['better-bujo','bujo-equals'])r.push(await app.plugins.enablePlugin(p));return {r,manifests:Object.keys(app.plugins.manifests),enabled:app.plugins.isEnabled()};})()");
await ev("(()=>{for(const b of document.querySelectorAll('.modal-container button'))if(/Trust author/.test(b.textContent))b.click();})()");
await sleep(500);
result0.modalsLeft = await ev("document.querySelectorAll('.modal-container').length");
await cdp("Emulation.setDeviceMetricsOverride", { width: 900, height: 600, deviceScaleFactor: 2, mobile: false });
await ev("(async()=>{const f=app.vault.getFileByPath('test.md');const l=app.workspace.getLeaf(false);await l.openFile(f,{state:{mode:'source',source:false}});})()");
await sleep(1000);
const result = { vault: await ev("app.vault.adapter.basePath + ' | ' + app.vault.configDir + ' | ' + app.vault.getFiles().map(f=>f.path).join(',')"), enable: result0, plugins: await ev("Object.keys(app.plugins.plugins)") };
await shot("1-live-preview");

// interaction: on a blank line type "= typed" (-> "- = typed"), Enter, then Backspace at start of a fresh "= " item
const val = () => ev("app.workspace.activeEditor.editor.getValue()");
await ev("(()=>{const e=app.workspace.activeEditor.editor;e.focus();const n=e.lastLine();e.setCursor({line:n,ch:e.getLine(n).length});})()");
await key("Enter", "Enter", 13);
for (const t of ["=", " ", "typed"]) await cdp("Input.insertText", { text: t });
result.afterTyping = await val();
await key("Enter", "Enter", 13);
result.afterEnter = await val();
await cdp("Input.insertText", { text: "= second" });
await sleep(300);
await shot("2-after-typing");
result.lines = await ev("[...document.querySelectorAll('.cm-line')].slice(-4).map(l=>l.className+' | '+l.textContent)");
await ev("(()=>{const e=app.workspace.activeEditor.editor;const n=e.lastLine();e.setCursor({line:n,ch:4});})()");
await key("Backspace", "Backspace", 8);
result.afterBackspace = await val();
await ev("app.workspace.activeEditor.editor.setCursor({line:0,ch:0})");
await sleep(300);
await shot("2c-cursor-away");
await ev("(async()=>{const l=app.workspace.getLeaf(false);await l.setViewState({...l.getViewState(),state:{...l.getViewState().state,mode:'preview'}});})()");
await sleep(1000);
await shot("3-reading");
result.readingDom = await ev("[...document.querySelectorAll('.markdown-reading-view .markdown-preview-sizer > div')].map(d=>d.innerHTML).filter(h=>/=|h1/.test(h)).join('\\n---\\n')");
result.markerStyle = await ev("(()=>{const m=document.querySelector('.bbe-marker');if(!m)return null;const s=getComputedStyle(m);return {filter:s.filter,textShadow:s.textShadow,color:s.color};})()");

ws.close(); proc.kill();
fs.writeFileSync(path.join(OUT, "result.json"), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
