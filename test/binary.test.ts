import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "./fixture";
import { hash, randomId, safePath, b64, encoder, type Entry, type Action } from "../src/shared/protocol";
import { MAX_ATTACHMENT } from "../src/shared/content";
import { packet } from "../src/shared/binary";
const bytes = (...xs: number[]) => new Uint8Array(xs).buffer;
const data = bytes(0x89, 80, 78, 71, 13, 10, 26, 10, 0, 255, 0, 191, 222, 11, 10, 10, 13, 10);
const put = (library: string, path: string, content: ArrayBuffer, base: Entry | null = null): Action => ({
  kind: "write",
  library,
  change: { path, content, base, opId: randomId() },
});
test("attachment policy allows common files but rejects unsafe names", () => {
  for (const ext of [
    "jpg",
    "PNG",
    "pdf",
    "m4a",
    "mp4",
    "webp",
    "heic",
    "gif",
    "svg",
    "docx",
    "xlsx",
    "zip",
    "epub",
    "mp3",
    "avif",
  ])
    assert(safePath("测试/照片." + ext));
  for (const name of [
    ".obsidian/session.png",
    "x/.private/file.pdf",
    "../x.jpg",
    "_Local/a.png",
    "unrecognized",
    "a.exe",
    "a.js",
    "a.key",
    "x/html.html",
    "foo/..//b.png",
    "x.constructor",
  ])
    assert(!safePath(name));
});
test("cross-device binary lifecycle, original bytes, content type, old client view, rename and conflicts", async (t) => {
  const f = await fixture();
  t.after(() => f.dispose());
  const a = await f.connect(),
    b = await f.connect();
  const library = (await a.api({ kind: "createLibrary", name: "Lab", opId: randomId() })).library.id;
  const path = "资料/聊天 📷.PNG";
  const first = (await a.api(put(library, path, data))).entry;
  assert.equal(first.hash, await hash(data));
  assert.equal(f.db.get(first.id)?.mimeType, "image/png");
  const legacy = await b.api({ kind: "list", library });
  assert.equal(legacy.entries.length, 0);
  const second = await b.api({ kind: "list", library, includeAttachments: true });
  assert.deepEqual(second.entries, [first]);
  const downloaded = (await b.api({ kind: "read", library, entry: first })).content;
  assert.deepEqual(downloaded, data);
  const other = bytes(0, 0, 0, 128, 255);
  const modified = (await b.api(put(library, path, other, first))).entry;
  await a.api(put(library, path, data, first), 409);
  const moved = (await a.api(put(library, "新位置/Moved.png", other, modified))).entry;
  assert.equal(moved.id, first.id);
  assert.deepEqual((await a.api({ kind: "read", library, entry: moved })).content, other);
  const empty = (await a.api(put(library, "空白.txt", new ArrayBuffer(0)))).entry;
  assert.equal((await b.api({ kind: "read", library, entry: empty })).content.byteLength, 0);
});
test("large file uses a Google upload session, rejects foreign upload destination", async (t) => {
  const f = await fixture();
  t.after(() => f.dispose());
  const a = await f.connect();
  const library = (await a.api({ kind: "createLibrary", name: "Lab", opId: randomId() })).library.id;
  const big = new Uint8Array(5 * 1024 * 1024 + 13);
  big.set([1, 2, 3]);
  big.set([0, 255, 99], big.byteLength - 3);
  const obj = (await a.api(put(library, "大文件.pdf", big.buffer))).entry;
  assert.equal(f.fake.sessions, 1);
  assert.equal(obj.hash, await hash(big.buffer));
  const result = (await a.api({ kind: "read", library, entry: obj })).content;
  assert.equal(await hash(result), obj.hash);
  f.fake.badUploadLocation = true;
  await a.api(put(library, "other.pdf", big.buffer), 502);
  assert.equal(f.fake.writes, 1);
});
test("reject malformed or oversized binary envelopes and truncated bodies", async (t) => {
  const f = await fixture();
  t.after(() => f.dispose());
  const a = await f.connect();
  const action = put("library", "a.png", data);
  const encoded = packet(action)!;
  const large = {
    kind: "write",
    library: "library",
    change: { path: "a.png", base: null, opId: randomId() },
    length: MAX_ATTACHMENT + 1,
  };
  const hdr = b64(encoder.encode(JSON.stringify(large)));
  assert.equal((await a.raw(data, hdr)).status, 413);
  assert.equal((await a.raw(data.slice(0, 2), encoded.header)).status, 409);
  assert.equal((await a.raw(data, "not-an-envelope")).status, 400);
  assert.equal(f.fake.writes, 0);
});
test("uploads with the same name from two Macs preserve a single remote original", async (t) => {
  const f = await fixture();
  t.after(() => f.dispose());
  const a = await f.connect(),
    b = await f.connect();
  const library = (await a.api({ kind: "createLibrary", name: "Parallel", opId: randomId() })).library.id;
  const left = put(library, "Attachments/our image.PNG", data);
  const right = put(library, "attachments/OUR IMAGE.png", bytes(16, 66));
  const statuses = await Promise.all(
    [a, b].map(async (d, i) => {
      const result = await f.dispatch("/v1/session", {}, d.device + "." + d.secret);
      const { access } = (await result.json()) as { access: string };
      return (await f.dispatch("/v1/sync", i === 0 ? left : right, d.device + "." + access)).status;
    }),
  );
  assert.deepEqual(statuses.sort(), [200, 409]);
  assert.equal(f.fake.writes, 1);
});
