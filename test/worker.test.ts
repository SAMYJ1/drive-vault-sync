import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./fixture";
import { randomId } from "../src/shared/protocol";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

test("Worker Google authorization and one-use device exchange", async (t) => {
  const lab = await fixture();
  t.after(() => lab.dispose());
  assert.equal((await lab.dispatch("/v1/sync", { kind: "libraries" })).status, 401);
  assert.equal((await lab.browser((await lab.begin()).tx, true)).status, 410);
  lab.fake.missingScope = true;
  assert.equal((await lab.browser((await lab.begin()).tx)).status, 403);
  lab.fake.missingScope = false;
  lab.fake.replaceEmail = "other@example.invalid";
  assert.equal((await lab.browser((await lab.begin()).tx)).status, 403);
  lab.fake.replaceEmail = "";
  const handoff = await lab.handoff();
  assert.equal((await lab.dispatch("/v1/exchange", { ...handoff, verifier: randomId() })).status, 410);
  const pair = await Promise.all([
    lab.dispatch("/v1/exchange", handoff),
    lab.dispatch("/v1/exchange", handoff),
  ]);
  assert.deepEqual(pair.map((r) => r.status).sort(), [200, 410]);
});
test("two clients, pagination, update, rename, duplicate request, conflicts, scope and revocation", async (t) => {
  const lab = await fixture();
  t.after(() => lab.dispose());
  const a = await lab.connect();
  lab.fake.skipRefresh = true;
  const b = await lab.connect();
  const library = (await a.api({ kind: "createLibrary", name: "Lab", opId: randomId() })).library.id;
  assert.equal((await b.api({ kind: "libraries" })).libraries[0].id, library);
  const submit = (text: string, path = "a/b/云笔记.md", base = null) => ({
    kind: "write",
    library,
    change: { path, content: text, opId: randomId(), base },
  });
  const newFile = submit("开始\n\n🙂\r\n");
  const first = (await a.api(newFile)).entry;
  assert.equal((await a.api(newFile)).entry.id, first.id);
  assert.equal(lab.fake.writes, 1);
  await a.api({ ...newFile, change: { ...newFile.change, content: "different" } }, 422);
  assert.equal((await b.api({ kind: "read", entry: first, library })).content, newFile.change.content);
  assert.equal((await b.api({ kind: "list", library })).entries.length, 1);
  const race = await Promise.allSettled([
    a.api(submit("A", first.path, first)),
    b.api(submit("B", first.path, first)),
  ]);
  assert.equal(race.filter((x) => x.status === "fulfilled").length, 1);
  assert.equal(lab.fake.writes, 2);
  await a.api(submit("stale", first.path, first), 409);
  const second = (await b.api({ kind: "list", library })).entries[0];
  const moved = (await a.api(submit("再编辑", "移动/改名.md", second))).entry;
  assert.equal(first.id, moved.id);
  assert.equal((await b.api({ kind: "list", library })).entries[0].path, moved.path);
  await b.api(submit("bad", "../bad.md"), 400);
  const other = (await a.api({ kind: "createLibrary", name: "Other", opId: randomId() })).library.id;
  await b.api({ kind: "read", entry: moved, library: other }, 409);
  lab.fake.incomplete = true;
  await a.api({ kind: "list", library }, 503);
  lab.fake.incomplete = false;
  lab.db.get(moved.id)!.shared = true;
  await a.api({ kind: "list", library }, 409);
  lab.db.get(moved.id)!.shared = false;
  await a.api({ kind: "revoke", device: b.device });
  await b.api({ kind: "libraries" }, 401);
  assert.equal((await a.api({ kind: "devices" })).devices.length, 1);
  await a.api({ kind: "disconnect" });
  assert(lab.fake.revoked);
  await a.api({ kind: "libraries" }, 401);
});
test("lost confirmation, SQLite restart, replay without a second Drive upload", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "dvs-state-"));
  const lab = await fixture(dir);
  t.after(async () => {
    await lab.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  const a = await lab.connect();
  const { library } = await a.api({ kind: "createLibrary", name: "Default", opId: randomId() });
  const req = {
    kind: "write",
    library: library.id,
    change: { base: null, opId: randomId(), content: "test", path: "恢复.md" },
  };
  lab.fake.dropNext = true;
  await a.api(req, 503);
  await lab.restart();
  const receipt = await a.api(req);
  assert.equal(lab.fake.writes, 1);
  assert.equal((await a.api({ kind: "read", library: library.id, entry: receipt.entry })).content, "test");
});

test("a stale Drive list must not permit the same path to be created twice", async (t) => {
  const lab = await fixture();
  t.after(() => lab.dispose());
  const a = await lab.connect(),
    b = await lab.connect();
  const { library } = await a.api({ kind: "createLibrary", name: "Demo", opId: randomId() });
  const post = (content: string) => ({
    kind: "write",
    library: library.id,
    change: { base: null, opId: randomId(), path: "note.md", content },
  });
  const first = (await a.api(post("first"))).entry;
  lab.fake.hideFile = first.id;
  const retry = await b.api(post("second"), 409);
  assert.equal(retry.error, "conflict");
  assert.equal(lab.fake.writes, 1);
  lab.fake.hideFile = "";
  const moved = await a.api({
    kind: "write",
    library: library.id,
    change: { base: first, opId: randomId(), path: "moved.md", content: "first" },
  });
  assert.equal(moved.entry.id, first.id);
  const replacement = await a.api(post("new file at old name"));
  assert.notEqual(replacement.entry.id, first.id);
});

test("a rate-limited upload can be followed by a newer local edit", async (t) => {
  const lab = await fixture();
  t.after(() => lab.dispose());
  const a = await lab.connect();
  const { library } = await a.api({ kind: "createLibrary", name: "Demo", opId: randomId() });
  const submit = (content: string) => ({
    kind: "write",
    library: library.id,
    change: { path: "note.md", content, base: null, opId: randomId() },
  });
  lab.fake.rateLimited = true;
  await a.api(submit("unsent"), 429);
  lab.fake.rateLimited = false;
  const saved = await a.api(submit("newer"));
  assert.equal(lab.db.get(saved.entry.id)?.body, "newer");
  assert.equal(lab.fake.writes, 1);
});

test("reject bulky login requests before consuming device state", async (t) => {
  const lab = await fixture();
  t.after(() => lab.dispose());
  assert.equal(
    (
      await lab.dispatch("/v1/login", {
        challenge: randomId(),
        vault: "Lab",
        deviceName: "Mac",
        extra: "x".repeat(17000),
      })
    ).status,
    413,
  );
});

test("Safari can finish in the initiating tab without a redirect cookie, but a copied URL cannot", async (t) => {
  const lab = await fixture();
  t.after(() => lab.dispose());
  const verifier = randomId();
  const { challenge } = await import("../src/shared/protocol");
  const { tx } = (await (
    await lab.dispatch("/v1/login", {
      deviceName: "iPhone / iPad",
      vault: "DriveSyncLab",
      challenge: await challenge(verifier),
    })
  ).json()) as { tx: string };
  const initial = await lab.dispatch("/oauth/start?tx=" + tx);
  assert.equal(initial.status, 200);
  assert.match(initial.headers.get("Content-Security-Policy")!, /script-src 'nonce-/);
  const first = await initial.text();
  const url = new URL(JSON.parse(first.match(/location\.replace\((".*?")\)/)![1]));
  const proof = first.match(/sessionStorage\.setItem\("[^"]+","([\w-]+)"\)/)![1];
  const back = lab.issue(url);
  const callback = await lab.dispatch(back);
  assert.equal(callback.status, 200);
  const page = await callback.text();
  assert(!page.includes(proof));
  assert(!page.includes("obsidian://"));
  assert(page.includes("sessionStorage.getItem"));
  const data = Object.fromEntries(new URL(back, "https://lab.invalid").searchParams);
  const finish = (tab: string, origin = "https://lab.invalid") => lab.finishTab({ ...data, tab }, origin);
  assert.equal((await finish(proof, "https://wrong.invalid")).status, 403);
  assert.equal((await finish(randomId())).status, 410);
  assert.equal(lab.fake.issued, 0);
  const good = await finish(proof);
  assert.equal(good.status, 200);
  const ticket = (await good.text()).match(/ticket=([\w-]+)/)![1];
  assert.equal((await finish(proof)).status, 410);
  assert.equal((await lab.dispatch("/v1/exchange", { tx, ticket, verifier })).status, 200);
});
