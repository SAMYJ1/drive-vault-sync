import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./fixture";
import { randomId, type Entry } from "../src/shared/protocol";
const mutation = (
  library: string,
  path: string,
  content: string,
  base: Entry | null = null,
  conflictOf?: string,
) => ({ kind: "write", library, change: { opId: randomId(), path, content, base, conflictOf } });
test("replacing a file saves its prior version for 30 days and restore creates a separate copy", async (t) => {
  const f = await fixture();
  t.after(() => f.dispose());
  const a = await f.connect();
  const library = (await a.api({ kind: "createLibrary", name: "Lab", opId: randomId() })).library.id;
  const original = (await a.api(mutation(library, "idea.md", "first"))).entry;
  await a.api(mutation(library, "idea.md", "second", original));
  const { versions } = await a.api({ kind: "history", library });
  assert.equal(versions.length, 1);
  assert.equal(versions[0].expiresAt - versions[0].createdAt, 30 * 86400000);
  assert.equal(versions[0].hash, original.hash);
  const preview = { kind: "preview", library, snapshot: versions[0].id };
  assert.equal((await a.api(preview)).content, "first");
  const other = (await a.api({ kind: "createLibrary", name: "Separate", opId: randomId() })).library;
  await a.api({ ...preview, library: other.id }, 410);
  assert.equal((await a.api({ kind: "list", library })).entries.length, 1);
  const result = await a.api({ kind: "restore", library, snapshot: versions[0].id, opId: randomId() });
  assert.notEqual(result.entry.id, original.id);
  assert.equal(f.db.get(result.entry.id)?.body, "first");
  assert.equal(f.db.get(original.id)?.body, "second");
});
async function rivals() {
  const f = await fixture(),
    a = await f.connect(),
    b = await f.connect();
  const library = (await a.api({ kind: "createLibrary", opId: randomId(), name: "Shared" })).library.id;
  const main = (await a.api(mutation(library, "Idea.md", "Mac A"))).entry;
  const variant = (await b.api(mutation(library, "Idea (冲突 000000000001).md", "Mac B", null, main.id)))
    .entry;
  const list = { kind: "list", library, center: true };
  const decision = (choice: string, text?: string) => ({
    kind: "resolve",
    library,
    resolution: { opId: randomId(), choice, main, variant, text },
  });
  return { f, a, b, main, variant, library, list, decision };
}
test("one client resolves a conflict, another sees only the result, history keeps both sides", async (t) => {
  const { f, a, b, main, variant, library, list, decision } = await rivals();
  t.after(() => f.dispose());
  const before = await b.api(list);
  assert.equal(before.conflicts.length, 1);
  assert.equal(before.conflicts[0].main.id, main.id);
  const action = decision("variant");
  const receipt = (await a.api(action)).outcome;
  assert.equal(receipt.main.hash, variant.hash);
  assert.deepEqual((await a.api(action)).outcome, receipt);
  await b.api(decision("main"), 409);
  const after = await b.api(list);
  assert.equal(after.conflicts.length, 0);
  assert.equal(after.entries.length, 1);
  assert.equal(after.retired[0].id, variant.id);
  assert.equal(f.db.get(main.id)?.body, "Mac B");
  assert(f.db.get(variant.id)?.trashed);
  const snapshots = (await b.api({ kind: "history", library })).versions;
  assert.deepEqual(new Set(snapshots.map((v: Entry) => v.hash)), new Set([main.hash, variant.hash]));
  assert.equal((await b.api({ kind: "history", library, query: "unrelated" })).versions.length, 0);
  assert.equal((await b.api({ kind: "history", library, query: "idea.MD" })).versions.length, 2);
  await b.api({ kind: "history", library, query: { bad: true } }, 400);
});
test("concurrent decisions commit once; keeping both leaves two ordinary files and no open issue", async (t) => {
  const { f, a, b, list, decision } = await rivals();
  t.after(() => f.dispose());
  const actions = [decision("both"), decision("both")];
  const results = await Promise.all(
    [a, b].map(async (client, i) => {
      const res = await f.dispatch("/v1/session", {}, client.device + "." + client.secret);
      const token = ((await res.json()) as { access: string }).access;
      const r = await f.dispatch("/v1/sync", actions[i], client.device + "." + token);
      return r.status;
    }),
  );
  assert.deepEqual(results.sort(), [200, 409]);
  const c = await f.connect();
  const active = await c.api(list);
  assert.equal(active.entries.length, 2);
  assert.equal(active.conflicts.length, 0);
  assert.equal(active.retired.length, 0);
});
test("do not publish a decision when an archive copy or stale comparison fails", async (t) => {
  const { f, a, b, main, variant, library, list, decision } = await rivals();
  t.after(() => f.dispose());
  f.fake.backupFailure = true;
  await a.api(decision("variant"), 503);
  assert.equal(f.db.get(main.id)?.body, "Mac A");
  assert(!f.db.get(variant.id)?.trashed);
  f.fake.backupFailure = false;
  await b.api(mutation(library, main.path, "Mac A revised", main));
  await a.api(decision("variant"), 409);
  assert.equal((await b.api(list)).conflicts.length, 1);
  assert.equal(f.db.get(main.id)?.body, "Mac A revised");
});
test("resolving an unrelated pair is denied; interrupted cleanup is retried safely", async (t) => {
  const { f, a, b, main, library, list, decision } = await rivals();
  t.after(() => f.dispose());
  const unrelated = (await a.api(mutation(library, "separate.md", "private"))).entry;
  const invalid = decision("main");
  invalid.resolution.variant = unrelated;
  await a.api(invalid, 409);
  assert(!f.db.get(unrelated.id)?.trashed);
  f.fake.trashFailure = true;
  await b.api(decision("merge", "joined text"));
  assert.equal(f.db.get(main.id)?.body, "joined text");
  assert.equal((await a.api(list)).conflicts.length, 0);
  f.fake.trashFailure = false;
  assert.equal((await a.api(list)).entries.length, 2);
  assert.equal([...f.db.values()].filter((x) => x.trashed).length, 1);
});
test("retrying cleanup never trashes a copy moved outside the vault", async (t) => {
  const { f, a, b, variant, list, decision } = await rivals();
  t.after(() => f.dispose());
  f.fake.trashFailure = true;
  await a.api(decision("main"));
  f.fake.trashFailure = false;
  const item = f.db.get(variant.id)!;
  item.parents = ["other-folder"];
  await b.api(list, 409);
  assert.equal(item.trashed, false);
});
test("legacy copies require an explicit choice and ordinary lookalike files stay out of the center", async (t) => {
  const { f, a, b, main, variant, library, list, decision } = await rivals();
  t.after(() => f.dispose());
  const props = f.db.get(variant.id)!.appProperties;
  delete props.dvsConflictOf;
  delete props.dvsManaged;
  const first = (await b.api(list)).conflicts;
  assert.equal(first[0].legacy, true);
  await b.api(decision("auto", "unwanted"), 409);
  const lookalike = (await a.api(mutation(library, "Idea (冲突 000000000007).md", "personal"))).entry;
  await a.api(mutation(library, lookalike.path, "normal edit", lookalike));
  assert.equal((await b.api(list)).conflicts.length, 1);
  await b.api(decision("both"));
  const result = await a.api(list);
  assert.equal(result.entries.length, 3);
  assert.equal(result.conflicts.length, 0);
  assert.equal(f.db.get(main.id)!.body, "Mac A");
  assert.equal(f.db.get(variant.id)!.body, "Mac B");
});
test("picture originals are both previewable after adopting a variant, with no file or alert recreated", async (t) => {
  const f = await fixture();
  t.after(() => f.dispose());
  const a = await f.connect(),
    b = await f.connect();
  const library = (await a.api({ kind: "createLibrary", name: "Pictures", opId: randomId() })).library.id;
  const write = async (path: string, bytes: number[], conflictOf?: string) =>
    (
      await a.api({
        kind: "write",
        library,
        change: { opId: randomId(), path, content: new Uint8Array(bytes).buffer, base: null, conflictOf },
      })
    ).entry;
  const main = await write("Cover.png", [0, 1, 255]),
    variant = await write("Cover (冲突 ffeeffeeffee).png", [4, 5, 6], main.id);
  await b.api({
    kind: "resolve",
    library,
    resolution: { opId: randomId(), main, variant, choice: "variant" },
  });
  const { versions } = await a.api({ kind: "history", library });
  assert.equal(versions.length, 2);
  for (const s of versions) {
    const r = await a.api({ kind: "preview", library, snapshot: s.id });
    assert.deepEqual([...new Uint8Array(r.content)], s.side === "main" ? [0, 1, 255] : [4, 5, 6]);
  }
  const list = await a.api({ kind: "list", library, center: true, includeAttachments: true });
  assert.equal(list.conflicts.length, 0);
  assert.equal(list.entries.length, 1);
  assert.equal(list.entries[0].hash, variant.hash);
  const backup = [...f.db.values()].find((x) => x.appProperties.dvsSnapshot === versions[0].id)!;
  backup.shared = true;
  await a.api({ kind: "preview", library, snapshot: versions[0].id }, 409);
});
