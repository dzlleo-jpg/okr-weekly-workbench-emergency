import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const inline = file => Array.from(read(file).matchAll(/<script>([\s\S]*?)<\/script>/gi), m => new vm.Script(m[1], {filename:file}));

test("周报按顺序加载全部资源，缓存版本与实际文件一致", () => {
  const assets = Array.from(read("tracker.html").matchAll(/(?:src|href)="\.\/([\w.-]+\.(?:css|js))\?v=([^"]+)"/g));
  assert.deepEqual(assets.map(m => m[1]), ["canvas.css", "save.js", "canvas.js", "weekly.js"]);
  for (const [, file, token] of assets) {
    const code = read(file);
    assert.equal(token, createHash("sha256").update(code).digest("hex").slice(0, 12), file+" 已变动，请运行 node scripts/version-assets.mjs");
    if (file.endsWith(".js")) new vm.Script(code, {filename:file});
  }
});

for (const file of ["index.html", "legacy/tracker.html"]) {
  test(file + " 的自动和手动跳转保留隔离编号、周次和锚点", () => {
    let target;
    const link = {};
    const search = "?verify=verify-regression&week=2026-12-07", hash = "#section";
    const location = { search, hash, replace(url) { target = url; } };
    const document = {getElementById: () => link};
    for (const script of inline(file)) script.runInNewContext({location,document});
    const base = new URL(file, "https://example.invalid/workbench/");
    for (const url of [target, link.href]) {
      assert.equal(new URL(url, base).href, "https://example.invalid/workbench/tracker.html"+search+hash);
    }
  });
}

test("进展及反馈页的内嵌脚本语法正确", () => {
  for (const file of ["progress.html","feedback.html"]) assert.ok(inline(file).length);
});

test("中文输入法选字、最终输入和失焦只提交一次",()=>{
  const source=read("canvas.js");
  const events={},patches=[];
  const el={value:"",addEventListener:(name,handler)=>{events[name]=handler;}};
  const context={window:{addEventListener(){}},document:{addEventListener(){},fonts:null}};
  vm.runInNewContext(source,context);
  context.window.Canvas.bindInput(el,v=>patches.push(v));
  events.compositionstart();
  el.value="ni";
  events.input({isComposing:true});
  assert.deepEqual(patches,[]);
  el.value="你";
  events.compositionend();
  events.input({});
  events.blur();
  assert.deepEqual(patches,["你"]);
  el.value="你完成了本周进展";
  events.blur();
  events.blur();
  assert.deepEqual(patches,["你","你完成了本周进展"]);
});
