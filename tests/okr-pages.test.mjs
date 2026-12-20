import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import check from "node:test";
import vm from "node:vm";

const pages = new URL("../", import.meta.url);
const script = new vm.Script(readFileSync(new URL("save.js", pages), "utf8"), { filename: "save.js" });

const prior = "2026-12-07";
const current = "2026-12-14";
const pathFor = week => "okr/weeks/" + week;
const list = "okr/meta/weekList";
const clone = structuredClone;

function load() {
  // No browser storage or network is passed through to the code under test.
  const context = vm.createContext({ setTimeout, clearTimeout, crypto: webcrypto, console, structuredClone, URLSearchParams });
  script.runInContext(context);
  return context.OKRStore;
}

function text(task, lines) {
  task.thisWeek = lines.join("\n");
  task.thisWeekItems = lines;
}

function makeWeek(first = "第一条") {
  const a = {
    id: "a", title: "示例任务", owner: "甲、乙", status: "", pct: 50, lastWeek: "上次进展",
    retained: { other: "未知字段" },
  };
  text(a, [first, "第二条"]);
  const b = { ...clone(a), id: "b", title: "另一任务" };
  return {
    struct: [{ id: "p", title: "示例项目", krIds: ["a", "b"] }],
    krs: { a, b },
    extra: "原周报保留内容",
  };
}

function local() {
  const values = new Map();
  return {
    getItem(key) { return values.get(key) ?? null; },
    setItem(key, value) { values.set(key, String(value)); },
    removeItem(key) { values.delete(key); },
  };
}

// ETags identify the content at the requested path. Mutating any descendant
// between read and PUT forces the writer to refetch and reconcile the edit.
function fixture() {
  const api = load();
  const weeks = { [prior]: makeWeek("上周内容"), [current]: makeWeek() };
  const meta = { weekList: [prior, current] };
  const state = { okr: { weeks, meta } };
  const at = path => path.split("/").reduce((v, k) => v?.[k], state) ?? null;
  const tag = path => at(path) === null ? "null_etag" : createHash("sha256").update(JSON.stringify(at(path))).digest("hex");
  const attempts = [], writes = [];
  const io = {
    async read(path) {
      const result = { value: clone(at(path)), etag: tag(path) };
      await io.onRead?.(path, result);
      return result;
    },
    async put(path, value, etag) {
      attempts.push({ path, etag });
      await io.onPut?.(path, value);
      if (etag !== tag(path)) return false;
      const parts = path.split("/");
      const key = parts.pop();
      at(parts.join("/"))[key] = clone(value);
      writes.push(path);
      return true;
    },
  };
  function open(week = current, storage = local(), key = "draft-" + week) {
    const store = api.create({ io, week, data: clone(weeks[week]), key, storage, notify() {} });
    return { store, storage, key, draft: () => JSON.parse(storage.getItem(key)) };
  }
  return { api, weeks, meta, io, open, attempts, writes };
}

function confirm(store, draft) {
  assert.equal(store.busy, false);
  assert.equal(store.failed, false);
  assert.ok(!store.conflict);
  assert.equal(draft(), null);
}

check("Pages saves structured text, verifies it, and preserves unrelated data", async () => {
  const { weeks, open, writes, attempts, io } = fixture();
  const { store, draft } = open();
  const before = clone(weeks);
  const lines = ["一条内换行\n内容保留", "第二条"];
  let checked = false;
  io.onRead = () => { if (writes.length) checked = true; };
  store.items("a", lines);
  assert.ok(draft(), "draft should persist even before the write delay");
  assert.ok(store.busy);
  await store.flush();
  confirm(store, draft);
  assert.ok(checked, "a PUT acknowledgement alone is insufficient");
  assert.ok(attempts.every(a => a.etag && a.path.startsWith(pathFor(current))));
  const { a, b } = weeks[current].krs;
  assert.deepEqual(a.thisWeekItems, lines);
  assert.equal(a.thisWeek, lines.join("\n"));
  assert.deepEqual(a.retained, before[current].krs.a.retained);
  assert.deepEqual(b, before[current].krs.b);
  assert.equal(weeks[current].extra, before[current].extra);
  assert.deepEqual(weeks[prior], before[prior]);
});

check("Pages retry replays failed progress, not just the project list", async () => {
  const { weeks, open, io } = fixture();
  const { store, draft } = open();
  io.onPut = () => { throw new Error("模拟断网"); };
  store.items("a", ["断网前输入", "第二条"]);
  await store.flush();
  assert.ok(store.failed);
  assert.ok(draft());
  assert.equal(weeks[current].krs.a.thisWeekItems[0], "第一条");
  delete io.onPut;
  store.retry();
  await store.flush();
  assert.ok(store.conflict?.canChoose, "unknown delivery requires confirmation before resending");
  await store.resolve(true);
  confirm(store, draft);
  assert.equal(weeks[current].krs.a.thisWeekItems[0], "断网前输入");
  assert.equal(weeks[current].krs.a.thisWeek, "断网前输入\n第二条");
});

check("Pages recovers a failed draft after reopening and protects other draft keys", async () => {
  const { weeks, open, io } = fixture();
  const storage = local();
  const other = open(prior, storage);
  const original = open(current, storage);
  io.onPut = () => { throw new Error("模拟断网"); };
  other.store.field("b", "owner", "上周草稿");
  original.store.field("a", "status", "本周草稿");
  await Promise.all([other.store.flush(), original.store.flush()]);
  const otherDraft = other.draft();
  assert.ok(otherDraft && original.draft());
  delete io.onPut;
  const { store, draft } = open(current, storage);
  store.restore(original.draft());
  await store.flush();
  assert.ok(store.conflict?.canChoose, "unknown delivery requires confirmation before resending");
  await store.resolve(true);
  confirm(store, draft);
  assert.equal(weeks[current].krs.a.status, "本周草稿");
  assert.equal(weeks[prior].krs.b.owner, "甲、乙");
  assert.deepEqual(other.draft(), otherDraft);
});

check("Pages never confirms an edit from a mismatching readback", async () => {
  const { open, writes, io } = fixture();
  const { store, draft } = open();
  io.onRead = (path, result) => {
    if (!writes.length) return;
    const task = result.value?.krs?.a ?? result.value;
    task.title = "服务器旧值";
  };
  store.field("a", "title", "本地修改");
  await store.flush();
  assert.ok(store.failed || store.conflict);
  assert.ok(draft(), "a mismatching response must not clear the draft");
});

check("Pages keeps newer typing when an earlier confirmation arrives and the next save fails", async () => {
  const { open, io, writes, weeks } = fixture();
  const { store, draft } = open();
  let edited = false;
  io.onRead = () => {
    if (!writes.length || edited) return;
    edited = true;
    store.items("a", ["还在输入", "第二条"]);
    io.onPut = () => { throw new Error("第二次写入失败"); };
  };
  store.items("a", ["已提交", "第二条"]);
  await store.flush();
  assert.ok(edited);
  assert.ok(store.failed);
  assert.ok(draft());
  assert.equal(weeks[current].krs.a.thisWeekItems[0], "已提交");
  assert.equal(store.data.krs.a.thisWeekItems[0], "还在输入");
  delete io.onPut;
  store.retry();
  await store.flush();
  assert.ok(store.conflict?.canChoose, "unknown delivery requires confirmation before resending");
  await store.resolve(true);
  confirm(store, draft);
  assert.equal(weeks[current].krs.a.thisWeekItems[0], "还在输入");
});

check("Pages retries a stale ETag without erasing a simultaneous field update", async () => {
  const { io, open, weeks, attempts } = fixture();
  const { store, draft } = open();
  io.onPut = () => {
    if (attempts.length === 1) weeks[current].krs.a.owner = "另一位填写者";
  };
  store.field("a", "pct", 75);
  await store.flush();
  confirm(store, draft);
  assert.ok(attempts.length >= 2);
  assert.notEqual(attempts[0].etag, attempts[1].etag);
  assert.equal(weeks[current].krs.a.owner, "另一位填写者");
  assert.equal(weeks[current].krs.a.pct, 75);
});

check("Pages merges separate lines from two clients editing the same legacy task", async () => {
  const { weeks, open } = fixture();
  const a = open(), b = open();
  a.store.items("a", ["甲修改", "第二条"]);
  b.store.items("a", ["第一条", "乙修改"]);
  await Promise.all([a.store.flush(), b.store.flush()]);
  confirm(a.store, a.draft);
  confirm(b.store, b.draft);
  assert.deepEqual(weeks[current].krs.a.thisWeekItems, ["甲修改", "乙修改"]);
  assert.equal(weeks[current].krs.a.thisWeek, "甲修改\n乙修改");
});

check("Pages keeps both versions of a same-line conflict and requires resolution", async () => {
  const { weeks, open } = fixture();
  const a = open(), b = open();
  a.store.items("a", ["甲先完成", "第二条"]);
  await a.store.flush();
  b.store.items("a", ["乙的内容", "第二条"]);
  await b.store.flush();
  assert.ok(b.store.conflict);
  assert.ok(b.draft());
  assert.equal(weeks[current].krs.a.thisWeekItems[0], "甲先完成");
  assert.equal(b.store.data.krs.a.thisWeekItems[0], "乙的内容");
});

check("Pages conflict resolution preserves the other writer's unrelated lines", async () => {
  const { weeks, open } = fixture();
  const a = open(), b = open();
  a.store.items("a", ["甲先完成", "甲还修改了第二条"]);
  await a.store.flush();
  b.store.items("a", ["乙选择保留第一条", "第二条"]);
  await b.store.flush();
  assert.ok(b.store.conflict?.canChoose);
  await b.store.resolve(true);
  confirm(b.store, b.draft);
  assert.deepEqual(weeks[current].krs.a.thisWeekItems, ["乙选择保留第一条", "甲还修改了第二条"]);
});

check("Pages a newly inserted line does not shift another person's edit to a different line", async () => {
  const { weeks, open } = fixture();
  const a = open(), b = open();
  a.store.items("a", ["第一条", "甲新增", "第二条"], { insert: 1 });
  await a.store.flush();
  b.store.items("a", ["第一条", "乙改第二条"]);
  await b.store.flush();
  confirm(b.store, b.draft);
  assert.deepEqual(weeks[current].krs.a.thisWeekItems, ["第一条", "甲新增", "乙改第二条"]);
});

check("Pages removal of a stale task is stopped if someone has updated it", async () => {
  const { open, weeks, writes } = fixture();
  const { store, draft } = open();
  text(weeks[current].krs.a, ["别人的新进展"]);
  store.structure("removeTask", 0, "a");
  await store.flush();
  assert.ok(store.conflict);
  assert.ok(draft());
  assert.equal(writes.length, 0);
  assert.deepEqual(weeks[current].struct[0].krIds, ["a", "b"]);
  assert.equal(weeks[current].krs.a.thisWeek, "别人的新进展");
});

check("Pages task creation and sorting preserve concurrent edits and unknown fields", async () => {
  const { open, weeks } = fixture();
  const { store, draft } = open();
  store.structure("addTask", 0);
  const id = store.data.struct[0].krIds.at(-1);
  store.field(id, "title", "本地新任务");
  store.structure("up", 0, id);
  weeks[current].krs.a.owner = "远端修改";
  await store.flush();
  confirm(store, draft);
  assert.equal(weeks[current].krs[id].title, "本地新任务");
  assert.deepEqual(weeks[current].struct[0].krIds, ["a", id, "b"]);
  assert.equal(weeks[current].krs.a.owner, "远端修改");
  assert.equal(weeks[current].extra, "原周报保留内容");
});

check("Pages a stale project reorder cannot hide someone else's new task", async () => {
  const { open, weeks } = fixture();
  const a = open(), b = open();
  a.store.structure("addTask", 0);
  await a.store.flush();
  const newId = weeks[current].struct[0].krIds.at(-1);
  b.store.structure("up", 0, "b");
  await b.store.flush();
  assert.ok(b.store.conflict);
  assert.ok(b.draft());
  assert.ok(weeks[current].struct[0].krIds.includes(newId));
  assert.ok(weeks[current].krs[newId]);
});

check("Pages no ETag means no write and no cleared draft", async () => {
  const { open, io, attempts } = fixture();
  const { store, draft } = open();
  io.onRead = (path, result) => { result.etag = null; };
  store.field("b", "discuss", true);
  await store.flush();
  assert.ok(store.failed);
  assert.ok(draft());
  assert.equal(attempts.length, 0);
});

check("Pages week rollover repairs a missing index without replacing an existing report", async () => {
  const { api, io, weeks, meta, writes } = fixture();
  const before = clone(weeks);
  meta.weekList = [prior];
  const updated = await api.roll(io, current);
  assert.deepEqual(Array.from(updated), [prior, current]);
  assert.deepEqual(weeks, before);
  assert.deepEqual(writes, [list]);
});

check("Pages week rollover uses create-if-absent and preserves a concurrent first edit", async () => {
  const { api, io, weeks, meta, writes, attempts } = fixture();
  meta.weekList = [prior];
  delete weeks[current];
  const other = makeWeek("同时建周的另一人已填写");
  io.onPut = path => {
    if (path === pathFor(current)) weeks[current] = clone(other);
  };
  await api.roll(io, current);
  assert.deepEqual(weeks[current], other);
  assert.equal(attempts[0].etag, "null_etag");
  assert.deepEqual(writes, [list]);
  assert.deepEqual(meta.weekList, [prior, current]);
});

check("Pages rollover carries previous progress forward and clears only the new week", async () => {
  const { api, io, weeks, meta, writes } = fixture();
  meta.weekList = [prior];
  delete weeks[current];
  weeks[prior].krs.a.discuss = true;
  const old = clone(weeks[prior]);
  await api.roll(io, current);
  assert.deepEqual(weeks[prior], old);
  assert.equal(weeks[current].krs.a.lastWeek, old.krs.a.thisWeek);
  assert.equal(weeks[current].krs.a.thisWeek, "");
  assert.deepEqual(weeks[current].krs.a.thisWeekItems, [""]);
  assert.ok(!weeks[current].krs.a.discuss);
  assert.deepEqual(writes, [pathFor(current), list]);
});

check("Pages missing metadata never seeds the production database", async () => {
  const { api, io, meta, attempts } = fixture();
  meta.weekList = null;
  await assert.rejects(api.roll(io, current));
  assert.deepEqual(attempts, []);
});

check("Pages isolation rejects malformed and repeated IDs instead of falling back to production", () => {
  const { scope } = load();
  assert.equal(scope("").verify, "");
  assert.equal(scope("?id=verify-test").verify, "verify-test");
  assert.equal(scope("?verify=verify-test&week=" + current).verify, "verify-test");
  for (const invalid of ["?verify=", "?id=bad", "?verify=verify-", "?id=verify-x&verify=verify-y", "?verify=verify-a&verify=verify-a", "?id=verify-a%2Fb"]) {
    assert.throws(() => scope(invalid), undefined, invalid);
  }
  assert.equal(scope("?demo=1").preview, true);
  assert.equal(scope("?preview=0&preview=1").preview, true);
});

check("Pages writes each pending field after a failure, without clearing unconfirmed data", async () => {
  const { open, weeks, io } = fixture();
  const { store, draft } = open();
  io.onPut = () => { throw new Error("第一次提交失败"); };
  store.items("a", ["第一次修改", "第二条"]);
  await store.flush();
  store.field("a", "status", "另一个字段的修改");
  store.items("a", ["继续输入后的修改", "第二条"]);
  await store.flush();
  assert.ok(store.failed);
  assert.ok(draft());
  delete io.onPut;
  await store.retry();
  assert.ok(store.conflict?.canChoose, "unknown delivery requires confirmation before resending");
  await store.resolve(true);
  confirm(store, draft);
  assert.equal(weeks[current].krs.a.status, "另一个字段的修改");
  assert.equal(weeks[current].krs.a.thisWeek, "继续输入后的修改\n第二条");
});

check("Pages retry after a lost acknowledgement does not insert a progress line twice", async () => {
  const { open, weeks, io, writes } = fixture();
  const { store, draft } = open();
  io.onRead = () => {
    if (writes.length) throw new Error("读回失败");
  };
  store.items("a", ["第一条", "新增", "第二条"], { insert: 1 });
  await store.flush();
  assert.ok(store.failed && draft());
  const stored = clone(weeks[current].krs.a);
  assert.deepEqual(stored.thisWeekItems, ["第一条", "新增", "第二条"]);
  delete io.onRead;
  await store.retry();
  confirm(store, draft);
  assert.equal(writes.length, 1);
  assert.deepEqual(weeks[current].krs.a, stored);
});

check("Pages a restored draft detects a same-field change made while offline", async () => {
  const { open, weeks, io, writes } = fixture();
  const first = open();
  io.onRead = () => { throw new Error("读取时断网"); };
  first.store.field("a", "owner", "甲");
  await first.store.flush();
  delete io.onRead;
  weeks[current].krs.a.owner = "乙";
  const { store, draft } = open(current, first.storage);
  await store.restore(first.draft());
  assert.ok(store.conflict?.canChoose && draft());
  assert.equal(weeks[current].krs.a.owner, "乙");
  assert.equal(writes.length, 0);
  await store.resolve(false);
  confirm(store, draft);
  assert.equal(writes.length, 0);
});

check("Pages an old week's confirmation cannot clear this week's failed edit", async () => {
  const { open, io, weeks, writes } = fixture();
  const storage = local();
  const old = open(prior, storage), latest = open(current, storage);
  let delayed;
  io.onRead = async path => {
    if (path.startsWith(pathFor(prior)) && writes.length && !delayed) {
      delayed = true;
      latest.store.items("a", ["本周的未提交输入", "第二条"]);
      await latest.store.flush();
    }
  };
  io.onPut = path => {
    if (path.startsWith(pathFor(current))) throw new Error("本周保存失败");
  };
  old.store.field("a", "title", "上周编辑");
  await old.store.flush();
  confirm(old.store, old.draft);
  assert.ok(latest.store.failed && latest.draft());
  assert.equal(weeks[prior].krs.a.title, "上周编辑");
  assert.equal(latest.store.data.krs.a.thisWeekItems[0], "本周的未提交输入");
  assert.equal(weeks[current].krs.a.thisWeekItems[0], "第一条");
  assert.throws(() => old.store.restore(latest.draft()));
});

check("Pages project titles follow project IDs after someone reorders the list", async () => {
  const { weeks, open } = fixture();
  weeks[current].struct = [
    { id: "p", title: "目标一", krIds: ["a"] },
    { id: "q", title: "目标二", krIds: ["b"] },
  ];
  const { store, draft } = open();
  weeks[current].struct.reverse();
  store.title(0, "更新目标一");
  await store.flush();
  confirm(store, draft);
  assert.deepEqual(weeks[current].struct.map(p => p.title), ["目标二", "更新目标一"]);
});

check("Pages choosing the other version keeps independent local edits in a combined save",async()=>{
  const {weeks,open}=fixture();
  const a=open(),b=open();
  a.store.items("a",["对方修改了第一行","第二条"]);
  b.store.items("a",["我修改了第一条","我还修改了第二条"]);
  await a.store.flush();
  await b.store.flush();
  assert.ok(b.store.conflict);
  await b.store.resolve(false);
  confirm(b.store,b.draft);
  assert.deepEqual(weeks[current].krs.a.thisWeekItems,["对方修改了第一行","我还修改了第二条"]);
});

check("Pages a stale client cannot rewrite a task after a legacy line insert",async()=>{
  const {weeks,open,writes}=fixture();
  weeks[current].krs.a.progressIds=["first","second"];
  const a=open();
  a.store.items("a",["本地编辑","第二条"]);
  text(weeks[current].krs.a,["前置新行","第一条","第二条"]);
  await a.store.flush();
  assert.ok(a.store.conflict);
  assert.equal(writes.length,0);
  const b=open();
  b.store.items("a",["前置新行","第一条重写","第二条"]);
  await b.store.flush();
  confirm(b.store,b.draft);
  assert.deepEqual(weeks[current].krs.a.thisWeekItems,["前置新行","第一条重写","第二条"]);
});

check("Pages an unconfirmed item does not clear unrelated drafts on reload",async()=>{
  const {open,io,weeks}=fixture();
  const s=open();
  io.onPut=()=>{throw Error("写入失败");};
  s.store.field("a","status","新状态");
  await s.store.flush();
  const copy=s.draft();
  const other=open(current,s.storage,"new-tab");
  delete io.onPut;
  await other.store.restore(copy);
  assert.ok(other.store.conflict?.canChoose, "unknown delivery requires confirmation before resending");
  await other.store.resolve(true);
  assert.deepEqual(s.draft(),copy);
  assert.equal(weeks[current].krs.a.status,"新状态");
});

check("建周写入期间上周刚确认的内容，能带到本周", async () => {
  const { api, io, weeks, meta } = fixture();
  meta.weekList = [prior];
  delete weeks[current];
  let edited = false;
  io.onPut = path => {
    if (path === pathFor(current) && !edited) {
      edited = true;
      text(weeks[prior].krs.a, ["最后一次提交"]);
      weeks[prior].struct[0].krIds.pop();
      delete weeks[prior].krs.b;
    }
  };
  await api.roll(io, current);
  assert.equal(weeks[current].krs.a.lastWeek, "最后一次提交");
  assert.ok(!weeks[current].krs.b);
  assert.deepEqual(meta.weekList, [prior, current]);
});

check("建周期间遇到来源变化，也不覆盖另一人的第一笔新周进展", async () => {
  const { api, io, weeks, meta } = fixture();
  meta.weekList = [prior];
  delete weeks[current];
  const put = io.put;
  let edited = false;
  io.put = async (...args) => {
    const result = await put(...args);
    if (result && args[0] === pathFor(current) && !edited) {
      edited = true;
      text(weeks[prior].krs.a, ["补充上周进展"]);
      text(weeks[current].krs.a, ["同事的本周第一笔"]);
    }
    return result;
  };
  await api.roll(io, current);
  assert.equal(weeks[current].krs.a.thisWeek, "同事的本周第一笔");
  assert.equal(weeks[prior].krs.a.thisWeek, "补充上周进展");
});

check("断网后重试目录调整时保留其他人刚写的任务进展", async () => {
  const { open, weeks, io } = fixture();
  const a = open();
  io.onPut = () => { throw Error("未连接到服务器"); };
  a.store.structure("up", 0, "b");
  a.store.field("b", "owner", "新负责人");
  await a.store.flush();
  assert.ok(a.draft());
  delete io.onPut;
  text(weeks[current].krs.a, ["另一人的修改"]);
  const b = open();
  await b.store.restore(a.draft());
  assert.ok(b.store.conflict?.canChoose && b.draft());
  assert.deepEqual(weeks[current].struct[0].krIds, ["a", "b"]);
  await b.store.resolve(true);
  confirm(b.store, b.draft);
  assert.deepEqual(weeks[current].struct[0].krIds, ["b", "a"]);
  assert.equal(weeks[current].krs.a.thisWeek, "另一人的修改");
  assert.equal(weeks[current].krs.b.owner, "新负责人");
});

check("回执丢失后即使内容和版本完全恢复原值，也不自动覆盖同事的回退", async () => {
  const {open, weeks, io, writes} = fixture();
  const first = open(), initial = clone(weeks[current].krs.a), put = io.put;
  io.put = async (...args) => { await put(...args); throw Error("回执丢失"); };
  first.store.field("a","owner","新负责人");
  await first.store.flush();
  io.put = put;
  const other = open();
  other.store.field("a","owner",initial.owner);
  await other.store.flush();
  assert.deepEqual(weeks[current].krs.a, initial);
  await first.store.retry();
  assert.ok(first.store.conflict?.canChoose && first.draft());
  await first.store.resolve(false);
  assert.equal(writes.length, 2);
  assert.deepEqual(weeks[current].krs.a, initial);
});

check("队列中另有任务时也能提示其他人刚更新的进展",async()=>{
  const {open, io, weeks, writes} = fixture();
  const a = open();
  io.onRead = (path, readback) => {
    if(writes.length!==1 || !path.endsWith("/a"))return;
    text(weeks[current].krs.a, ["甲改一", "乙改二"]);
    readback.value = clone(weeks[current].krs.a);
  };
  a.store.items("a",["甲改一","第二条"]);
  a.store.field("b","owner","乙");
  await a.store.flush();
  confirm(a.store,a.draft);
  assert.ok(a.store.hasUpdate);
});
