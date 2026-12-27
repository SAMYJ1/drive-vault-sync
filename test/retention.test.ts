import { Recovery } from "../src/worker/recovery";
import type { Store, Item } from "../src/worker/drive";
import { hash } from "../src/shared/protocol";
import { WINDOW_MS } from "../src/shared/conflicts";
import test from "node:test";
import assert from "node:assert/strict";
test("a snapshot remains recoverable until the 30-day boundary, expires once, and does not delete user edits", async () => {
  let now = 1700000000000,
    sequence = 0;
  const objects = new Map<string, Item>(),
    values = new Map<string, unknown>(),
    trash: string[] = [],
    timers: number[] = [];
  const store: Store = {
    get: <T>(key: string) => values.get(key) as T | undefined,
    set: (k, v) => {
      values.set(k, v);
    },
    del: (k) => {
      values.delete(k);
    },
    scan: <T>(k: string) => [...values].filter(([name]) => name.startsWith(k)).map(([, v]) => v as T),
    transaction: (f) => f(),
    schedule: async (at) => {
      timers.push(at);
    },
  };
  const base = { id: "source-id", hash: await hash("body"), version: "1", path: "note.md" };
  const svc = new Recovery(
    store,
    {
      allocate: async () => "snapid-" + ++sequence,
      folder: async () => "archive-folder",
      copy: async (_, meta) => {
        const v = {
          ...meta,
          sha256Checksum: base.hash,
          ownedByMe: true,
          shared: false,
          trashed: false,
          version: "1",
          mimeType: "text/markdown",
        } as Item;
        objects.set(v.id, v);
        return v;
      },
      fresh: async (id) => objects.get(id)!,
      trash: async (object) => {
        trash.push(object.id);
        object.trashed = true;
      },
    },
    () => now,
  );
  const id = await svc.save("libraryID", base, "one", "auto", "main");
  const second = await svc.save("libraryID", base, "two", "resolve", "variant");
  const edited = await svc.open("libraryID", second);
  edited.file.sha256Checksum = "external-change";
  assert.equal(timers[0], now + WINDOW_MS);
  await assert.rejects(svc.open("wrongLibrary", id), /archive_expired/);
  now += 30 * 24 * 60 * 60 * 1000 - 1;
  await svc.expire();
  assert.equal((await svc.open("libraryID", id)).file.id, "snapid-1");
  now++;
  await assert.rejects(svc.open("libraryID", id), /archive_expired/);
  assert.deepEqual(svc.page("libraryID").versions, []);
  await svc.expire();
  await svc.expire();
  assert.deepEqual(trash, ["snapid-1"]);
  assert.equal(edited.file.trashed, false);
  // Filtering must also find older entries beyond the first page.
  for (let i = 0; i < 53; i++) {
    await svc.save(
      "libraryID",
      { ...base, path: i === 0 ? "earlier.md" : "latest.md" },
      "page-" + i,
      "edit",
      "main",
    );
    now++;
  }
  const first = svc.page("libraryID");
  assert.equal(first.versions.length, 50);
  assert.equal(svc.page("libraryID", first.next).versions.length, 3);
  assert.equal(svc.page("libraryID", undefined, "earlier").versions.length, 1);
  now += WINDOW_MS;
  await svc.expire();
  assert.equal(timers.at(-1), now + 60000);
  assert.equal(svc.page("libraryID").versions.length, 0);
  assert.equal(trash.length, 11);
  for (let i = 0; i < 5; i++) await svc.expire();
  assert.equal(new Set(trash).size, 54);
});
