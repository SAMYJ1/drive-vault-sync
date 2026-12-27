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
  await a.api({ kind: "renameDevice", name: "Mac A" });
  await b.api({ kind: "renameDevice", name: "Mac B" });
  const views = await a.api({ kind: "devices" });
  assert.equal(views.devices.find((d: { current: boolean }) => d.current).name, "Mac A");
  assert.equal(views.devices.find((d: { current: boolean }) => !d.current).name, "Mac B");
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
test("self-hosting supports only administrator-registered callback origins and paths", async (t) => {
  const { challenge } = await import("../src/shared/protocol");
  const { boundCallback } = await import("../src/worker/origins");
  const site = {
    APP_ORIGIN: "https://one.invalid",
    ADDITIONAL_ORIGINS: "https://two.invalid",
    OAUTH_CALLBACK_PATH: "/google/complete",
  };
  assert.equal(boundCallback(site, "https://two.invalid"), "https://two.invalid/google/complete");
  for (const bad of [
    "//bad.invalid/return",
    "/oauth/start",
    "/a/..",
    "/v1/sync",
    "/a?q=b",
    "https://bad.invalid",
  ])
    assert.equal(boundCallback({ ...site, OAUTH_CALLBACK_PATH: bad }, site.APP_ORIGIN), undefined);
  const lab = await fixture(undefined, site.APP_ORIGIN, site);
  t.after(() => lab.dispose());
  const body = {
    vault: "Demo",
    deviceName: "Mac B",
    challenge: await challenge(randomId()),
    redirect_uri: "https://other.invalid/cb",
  };
  assert.equal((await lab.visit("https://other.invalid", "/v1/login", body)).status, 503);
  assert.equal((await lab.visit(site.APP_ORIGIN, "/oauth/callback")).status, 404);
  const { tx } = (await (await lab.visit(site.ADDITIONAL_ORIGINS, "/v1/login", body)).json()) as {
    tx: string;
  };
  assert.equal((await lab.visit(site.APP_ORIGIN, "/oauth/start?tx=" + tx)).status, 410);
  const open = await lab.visit(site.ADDITIONAL_ORIGINS, "/oauth/start?tx=" + tx);
  assert.equal(
    new URL(open.headers.get("location")!).searchParams.get("redirect_uri"),
    site.ADDITIONAL_ORIGINS + site.OAUTH_CALLBACK_PATH,
  );
  const own = await lab.connect();
  assert.equal((await own.api({ kind: "devices" })).devices.length, 1);
});
test("verified email alone cannot impersonate the pinned Google account", async (t) => {
  const { hash } = await import("../src/shared/protocol");
  const lab = await fixture(undefined, undefined, { ALLOWED_SUB_SHA256: await hash("lab-account") });
  t.after(() => lab.dispose());
  lab.fake.identity = "another-google-account";
  assert.equal((await lab.browser((await lab.begin()).tx)).status, 403);
  lab.fake.identity = "lab-account";
  const a = await lab.connect();
  assert.equal((await a.api({ kind: "devices" })).devices.length, 1);
});
test("production transition needs a fresh offline grant and preserves other device sessions", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "dvs-auth-"));
  const lab = await fixture(dir);
  t.after(async () => {
    await lab.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  const a = await lab.connect();
  const first = await a.api({ kind: "devices" });
  await lab.deploy({ GRANT_REVISION: "production-one" });
  assert.equal((await a.api({ kind: "devices" })).grant.needsLogin, true);
  lab.fake.skipRefresh = true;
  assert.equal((await lab.browser((await lab.begin()).tx)).status, 403);
  lab.fake.skipRefresh = false;
  const b = await lab.connect();
  assert.equal(lab.fake.refreshCount, 2);
  const second = await a.api({ kind: "devices" });
  assert.equal(second.devices.length, 2);
  assert(second.grant.renewed >= first.grant.renewed && !second.grant.needsLogin);
  assert.deepEqual((await b.api({ kind: "libraries" })).libraries, []);
  lab.fake.skipRefresh = true;
  await lab.connect();
  assert.equal((await a.api({ kind: "devices" })).devices.length, 3);
});

test("replacing an unconfirmed create reuses its preallocated Drive ID", async (t) => {
  const lab = await fixture();
  t.after(() => lab.dispose());
  const client = await lab.connect();
  const root = (await client.api({ kind: "createLibrary", name: "Lab", opId: randomId() })).library.id;
  const create = (content: string) => ({
    kind: "write",
    library: root,
    change: { path: "late.md", opId: randomId(), content, base: null },
  });
  const v1 = create("first save");
  lab.fake.failBeforeCommit = true;
  await client.api(v1, 503);
  const reserved = lab.fake.lastTarget;
  lab.fake.failBeforeCommit = false;
  const v2 = create("second save");
  const current = (await client.api(v2)).entry;
  assert.equal(current.id, reserved);
  assert.equal(lab.db.get(current.id)?.body, "second save");
  await client.api(v1, 409);
  assert.equal(lab.fake.writes, 1);
});

test("an uncertain update cannot be displaced by a separate writer with a stale version", async (t) => {
  const lab = await fixture();
  t.after(() => lab.dispose());
  const a = await lab.connect(),
    b = await lab.connect();
  const library = (await a.api({ kind: "createLibrary", name: "Test", opId: randomId() })).library.id;
  const submit = (content: string, base = null) => ({
    kind: "write",
    library,
    change: { opId: randomId(), path: "file.md", base, content },
  });
  const first = (await a.api(submit("original"))).entry;
  lab.fake.dropNext = true;
  await a.api(submit("written but reply was lost", first), 503);
  await b.api(submit("unsynced", first), 409);
  assert.equal(lab.db.get(first.id)?.body, "written but reply was lost");
});
