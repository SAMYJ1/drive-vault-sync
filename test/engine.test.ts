import test from "node:test";
import assert from "node:assert/strict";
import { Engine, emptyState, renamed, type Disk, type Remote } from "../src/plugin/engine";
import { SyncError, hash, randomId, safePath, type Entry, type Mutation } from "../src/shared/protocol";

class Files implements Disk {
  files = new Map<string, string>();
  paths() {
    return [...this.files.keys()];
  }
  async read(path: string) {
    assert(this.files.has(path));
    return this.files.get(path)!;
  }
  async create(p: string, v: string) {
    assert(!this.files.has(p));
    this.files.set(p, v);
  }
  async replace(p: string, prev: string, v: string) {
    if (this.files.get(p) !== prev) throw new SyncError("local_changed", 409);
    this.files.set(p, v);
  }
  async move(from: string, to: string, prev: string) {
    assert.equal(this.files.get(from), prev);
    await this.create(to, prev);
    this.files.delete(from);
  }
}
class Cloud implements Remote {
  db = new Map<string, Entry & { content: string }>();
  lost = false;
  online = true;
  writes = 0;
  async list() {
    if (!this.online) throw new SyncError("network", 503);
    return [...this.db.values()].map(({ content, ...f }) => f);
  }
  async read(f: Entry) {
    return this.db.get(f.id)!.content;
  }
  async write(m: Mutation) {
    assert(typeof m.content === "string");
    const saved = this.db.get(m.base?.id ?? "");
    if (
      saved?.version !== m.base?.version ||
      [...this.db.values()].some((f) => f.id !== m.base?.id && m.path === f.path)
    )
      throw new SyncError("conflict", 409);
    const f = {
      id: saved?.id ?? randomId(),
      path: m.path,
      hash: await hash(m.content),
      version: String(Number(saved?.version ?? 0) + 1),
    };
    this.db.set(f.id, { ...f, content: m.content });
    this.writes++;
    if (this.lost) {
      this.lost = false;
      throw new SyncError("timeout", 503);
    }
    return f;
  }
}
const note = "项目/随笔.md";
function device(c: Cloud) {
  const disk = new Files(),
    s = emptyState();
  const sync = () => new Engine(disk, c, s, async () => {}).sync();
  return { disk, s, sync };
}
async function shared() {
  const c = new Cloud(),
    a = device(c),
    b = device(c);
  await a.disk.create(note, "草稿");
  await a.sync();
  await b.sync();
  return { a, b, c };
}
test("sync scope and traversal checks", () => {
  assert(safePath(note));
  for (const item of [
    "../x.md",
    "a/../x.md",
    "/a.md",
    ".obsidian/x.md",
    "abc/.foo.md",
    "a\\x.md",
    "\\test.md",
    "./abc",
    "a//b.md",
    "a.dll",
    "CON.md",
    "x.exe",
    "config.json",
    "private.pem",
    "_Local/private.jpg",
  ])
    assert(!safePath(item), item);
});
test("new file, edit both ways, stable no-op and no body in metadata", async () => {
  const { a, b, c } = await shared();
  assert.equal(await b.disk.read(note), "草稿");
  b.disk.files.set(note, "来自手机 😃\n");
  await b.sync();
  await a.sync();
  assert.equal(await a.disk.read(note), "来自手机 😃\n");
  assert(!JSON.stringify(a.s).includes("来自手机"));
  await a.sync();
  await b.sync();
  assert.equal(c.writes, 2);
});
test("dirty local survives restart while offline", async () => {
  const { a, b, c } = await shared();
  c.online = false;
  a.disk.files.set(note, "离线稿");
  await assert.rejects(a.sync(), /network/);
  const state = structuredClone(a.s);
  c.online = true;
  await new Engine(a.disk, c, state, async () => {}).sync();
  await b.sync();
  assert.equal(await b.disk.read(note), "离线稿");
});
test("lost receipt then restart does not upload duplicate", async () => {
  const { a, c } = await shared();
  a.disk.files.set(note, "二稿");
  c.lost = true;
  await assert.rejects(a.sync(), /timeout/);
  const s = structuredClone(a.s);
  assert.equal(Object.keys(s.pending).length, 1);
  await new Engine(a.disk, c, s, async () => {}).sync();
  assert.equal(Object.keys(s.pending).length, 0);
  assert.equal(c.writes, 2);
});
test("offline divergent edits preserve both, retries are stable", async () => {
  const { a, b, c } = await shared();
  a.disk.files.set(note, "手机稿");
  b.disk.files.set(note, "电脑稿");
  await a.sync();
  const out = await b.sync();
  assert.equal(out.conflicts, 1);
  await a.sync();
  await b.sync();
  assert.deepEqual(a.disk.files, b.disk.files);
  assert.deepEqual(new Set(a.disk.files.values()), new Set(["手机稿", "电脑稿"]));
  assert.equal(c.writes, 3);
});
test("local and remote move preserve ID", async () => {
  const { a, b, c } = await shared();
  const id = (await c.list())[0].id;
  const next = "第二层/补记.md";
  await a.disk.move(note, next, "草稿");
  renamed(a.s, note, next);
  await a.sync();
  await b.sync();
  assert.deepEqual(a.disk.files, b.disk.files);
  assert.equal((await c.list())[0].id, id);
  assert.equal(await b.disk.read(next), "草稿");
});
test("no delete on either side, block on missing remote inventory", async () => {
  const { a, b, c } = await shared();
  a.disk.files.delete(note);
  assert.equal((await a.sync()).problems[0].code, "missing_local");
  assert.equal(c.db.size, 1);
  assert(!a.disk.files.has(note));
  c.db.clear();
  await assert.rejects(b.sync(), /remote_loss/);
  assert.equal(await b.disk.read(note), "草稿");
});
test("mid-pull edit is never replaced", async () => {
  const { a, b, c } = await shared();
  a.disk.files.set(note, "已送达");
  await a.sync();
  const original = c.read.bind(c);
  c.read = async (f) => {
    b.disk.files.set(note, "输入中");
    return original(f);
  };
  const report = await b.sync();
  assert.equal(report.problems[0].code, "local_changed");
  assert.equal(await b.disk.read(note), "输入中");
});
test("bad checksum never overwrites a note", async () => {
  const { a, b, c } = await shared();
  a.disk.files.set(note, "远端二稿");
  await a.sync();
  c.read = async () => "损坏";
  assert.equal((await b.sync()).problems[0].code, "file_changed");
  assert.equal(await b.disk.read(note), "草稿");
});
test("remote file with a colliding name after delete is blocked", async () => {
  const { a, c } = await shared();
  await a.disk.create("B.md", "other");
  await a.sync();
  c.db.delete((await c.list()).find((f) => f.path === note)!.id);
  await c.write({ base: null, opId: randomId(), content: "else", path: note });
  const o = await a.sync();
  assert(o.problems.some((p) => p.code === "missing_remote"));
  assert.equal(await a.disk.read(note), "草稿");
});
test("first contact with same path cannot overwrite unpublished changes", async () => {
  const { c } = await shared(),
    other = device(c);
  await other.disk.create(note, "别处的稿件");
  await other.sync();
  assert.equal(other.disk.files.size, 2);
  assert.equal(c.db.size, 2);
});

test("Mac A moving a file and Mac B editing it retain the new path and text in either order", async () => {
  for (const renameFirst of [true, false]) {
    const { a, b, c } = await shared();
    const dest = "新位置/随笔.md";
    await a.disk.move(note, dest, "草稿");
    renamed(a.s, note, dest);
    b.disk.files.set(note, "Mac B 的补充");
    const [first, second] = renameFirst ? [a, b] : [b, a];
    for (const d of [first, second, first, second]) await d.sync();
    assert.equal(c.db.size, 1);
    assert.equal((await c.list())[0].path, dest);
    assert.equal(a.s.conflicts.length + b.s.conflicts.length, 0);
    for (const d of [a, b]) {
      assert.equal(await d.disk.read(dest), "Mac B 的补充");
      assert.equal(d.disk.files.size, 1);
    }
  }
});
test("two Macs working on different notes converge without copies", async () => {
  const { a, b, c } = await shared();
  await b.disk.create("second.md", "two");
  await b.sync();
  await a.sync();
  a.disk.files.set(note, "Mac A");
  b.disk.files.set("second.md", "Mac B");
  await Promise.all([a.sync(), b.sync()]);
  await Promise.all([a.sync(), b.sync()]);
  assert.equal(c.db.size, 2);
  assert.deepEqual(a.disk.files, b.disk.files);
  assert.equal(await a.disk.read("second.md"), "Mac B");
  assert.equal(await b.disk.read(note), "Mac A");
});
test("lost reply plus a newer local edit is not an external conflict", async () => {
  const { a, b, c } = await shared();
  a.disk.files.set(note, "first request");
  c.lost = true;
  await assert.rejects(a.sync(), /timeout/);
  a.disk.files.set(note, "newer");
  await a.sync();
  await b.sync();
  assert.equal(c.db.size, 1);
  assert.equal(a.s.conflicts.length, 0);
  assert.equal(await b.disk.read(note), "newer");
});
test("identical simultaneous edits are idempotent", async () => {
  const { a, b, c } = await shared();
  a.disk.files.set(note, "same edit");
  b.disk.files.set(note, "same edit");
  await a.sync();
  await b.sync();
  assert.equal(c.writes, 2);
  assert.equal(c.db.size, 1);
});
