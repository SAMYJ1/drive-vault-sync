import { ensure, hash, key, safePath, type Entry } from "../shared/protocol";
import { isNote, mime, MAX_ATTACHMENT, sizeOf } from "../shared/content";
import { originalPath, WINDOW_MS } from "../shared/conflicts";
import { address, revision, type Journal, type NotesSession } from "./notes";
import type { Drive } from "./drive";

type Ref = { download_url: string; file_id: string; file_name?: string; mime_type?: string };
type Put = { kind: "put"; file?: Ref; data_base64?: string; expected_revision?: string };
type Rename = { kind: "rename"; new_path: string; expected_revision: string };
type Remove = { kind: "trash"; expected_revision: string };
type Mutation = { path: string; operation_id: string } & (Put | Rename | Remove);
type Saved = {
  stamp: string;
  original?: Entry;
  device: string;
  digest?: string;
  bytes?: number;
  receipt?: Record<string, unknown>;
};
const binaryPage = 96 * 1024;
const inlineLimit = 512 * 1024;
function encoded(bytes: ArrayBuffer) {
  let s = "";
  const view = new Uint8Array(bytes);
  for (let i = 0; i < view.length; i += 8192) s += String.fromCharCode(...view.subarray(i, i + 8192));
  return btoa(s);
}
async function fileBody(c: Put & { path: string }) {
  const ref = c.file;
  ensure((ref !== undefined) !== (c.data_base64 !== undefined), "one_file_required");
  if (!ref) {
    const raw = c.data_base64!;
    ensure(
      raw.length <= 699052 && /^[a-zA-Z0-9+/]+={0,2}$/.test(raw) && raw.length % 4 === 0,
      "invalid_base64",
    );
    const data = Uint8Array.from(atob(raw), (ch) => ch.charCodeAt(0));
    ensure(data.length <= inlineLimit, "too_large");
    return data.buffer;
  }
  let url: URL;
  try {
    url = new URL(ref.download_url);
  } catch {
    ensure(false, "invalid_file_source");
  }
  ensure(
    url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.port &&
      /^(?:[a-z0-9-]+\.)+oaiusercontent\.com$/.test(url.hostname) &&
      !url.hash,
    "invalid_file_source",
  );
  if (ref.file_name) ensure(mime(ref.file_name) === mime(c.path), "wrong_format");
  // Never forward cookies, Drive credentials or MCP authorization to the file host.
  const res = await fetch(url.href, {
    redirect: "manual",
    credentials: "omit",
    signal: AbortSignal.timeout(45000),
  });
  ensure(res.status === 200 && res.body, "file_download_failed", 409);
  const declared = Number(res.headers.get("Content-Length") ?? 0);
  ensure(Number.isSafeInteger(declared) && declared >= 0 && declared <= MAX_ATTACHMENT, "too_large");
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_ATTACHMENT) {
        await reader.cancel();
        ensure(false, "too_large");
      }
      parts.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  ensure(size > 0 && (!declared || res.headers.has("Content-Encoding") || size === declared), "short_file");
  const file = new Uint8Array(size);
  let pos = 0;
  for (const piece of parts) {
    file.set(piece, pos);
    pos += piece.length;
  }
  return file.buffer;
}

function valid(path: string) {
  ensure(safePath(path) && path.normalize("NFC") === path, "unsafe_path");
}
export class VaultFiles {
  constructor(
    private session: NotesSession,
    private journal: Journal,
    private drive: Drive,
  ) {
    ensure(session.manage && session.write, "permission_denied", 403);
  }
  private get root() {
    return this.session.vault;
  }
  async list(query: string, kind: string, offset: number) {
    const { entries, blocked } = await this.drive.fileIndex(this.root);
    const selected = entries
      .filter(
        (f) =>
          key(f.path).includes(key(query.trim())) &&
          (kind === "all" || isNote(f.path) === (kind === "note")),
      )
      .sort((a, b) => a.path.localeCompare(b.path, "en"));
    const files = await Promise.all(
      selected
        .slice(offset, offset + 50)
        .map(async (f) => ({
          path: f.path,
          revision: await revision(f),
          mime_type: mime(f.path),
          conflict: blocked.has(f.id),
          url: address(f),
        })),
    );
    return { files, next_offset: offset + files.length < selected.length ? offset + files.length : null };
  }
  async read(path: string, format: string, offset: number, expected?: string) {
    valid(path);
    ensure(!isNote(path), "not_binary");
    const { entries } = await this.drive.fileIndex(this.root);
    const f = entries.find((e) => e.path === path);
    ensure(f, "file_not_found", 404);
    const rev = await revision(f);
    ensure((offset === 0 || expected) && (!expected || expected === rev), "stale_revision", 409);
    const bytes = await this.drive.openFile(this.root, f);
    ensure(bytes instanceof ArrayBuffer && offset <= bytes.byteLength, "invalid_offset");
    const meta = {
      path,
      bytes: bytes.byteLength,
      mime_type: mime(path)!,
      sha256: f.hash,
      revision: rev,
      url: address(f),
    };
    if (format === "preview") {
      if (
        ["image/png", "image/jpeg", "image/webp", "image/gif"].includes(meta.mime_type) &&
        bytes.byteLength <= inlineLimit
      )
        return { ...meta, image_base64: encoded(bytes) };
      return { ...meta, preview_unavailable: true };
    }
    const end = Math.min(offset + binaryPage, bytes.byteLength);
    return {
      ...meta,
      data_base64: encoded(bytes.slice(offset, end)),
      next_offset: end < bytes.byteLength ? end : null,
    };
  }
  async change(c: Mutation) {
    valid(c.path);
    const dest = c.kind === "rename" ? c.new_path : c.path;
    valid(dest);
    if (c.kind === "rename") {
      ensure(
        key(dest) !== key(c.path) && mime(dest) === mime(c.path) && originalPath(dest) === dest,
        "invalid_destination",
      );
    }
    if (c.kind === "put") ensure(!isNote(c.path) && originalPath(dest) === dest, "not_binary");
    const op = await hash(JSON.stringify(["vault-file", this.root.id, c.operation_id]));
    const id = "file-op:" + op;
    // The download URL is short-lived and must never be persisted.
    const stamp = await hash(
      JSON.stringify(c.kind === "put" && c.file ? { ...c, file: c.file.file_id } : c),
    );
    const prior = this.journal.get<Saved>(id);
    ensure(!prior || prior.stamp === stamp, "operation_reused", 409);
    const { entries, blocked } = await this.drive.fileIndex(this.root);
    if (prior?.receipt) return { ...prior.receipt, replayed: true };
    const device = prior?.device ?? this.session.id;
    const row: Saved = prior ?? { stamp, device };
    const save = () => this.journal.set(id, row, Date.now() + WINDOW_MS);
    const finish = async (f: Entry) => {
      ensure(f.path === dest && f.hash === row.digest, "write_uncertain", 503);
      row.receipt = {
        path: dest,
        bytes: row.bytes,
        revision: await revision(f),
        operation_id: c.operation_id,
        url: address(f),
      };
      save();
      return row.receipt;
    };
    if (prior?.digest && c.kind !== "trash") {
      const found = await this.drive.confirmNote(this.root, device, op, prior.digest);
      if (found) return { ...(await finish(found)), replayed: true };
    }
    const current = entries.find((f) => key(f.path) === key(c.path));
    if (current) {
      ensure(
        current.path === c.path && c.expected_revision === (await revision(current)),
        "stale_revision",
        409,
      );
      ensure(!blocked.has(current.id), "open_conflict", 409);
    } else if (c.kind === "trash" && row.original) {
      ensure(c.expected_revision === (await revision(row.original)), "stale_revision", 409);
    } else ensure(c.kind === "put" && !c.expected_revision, "file_not_found", 404);
    if (c.kind === "trash") {
      const original = current ?? row.original!;
      row.original = original;
      save();
      await this.drive.removeFile(this.root, original, device, op);
      row.receipt = { path: c.path, trashed: true, undo_days: 30, operation_id: c.operation_id };
      save();
      return row.receipt;
    }
    if (c.kind === "rename") ensure(!entries.some((e) => key(e.path) === key(dest)), "name_taken", 409);
    const content =
      c.kind === "rename" ? await this.drive.openFile(this.root, current!) : await fileBody(c);
    const digest = await hash(content);
    ensure(!row.digest || row.digest === digest, "operation_reused", 409);
    ensure(c.kind === "rename" || digest !== current?.hash, "unchanged");
    row.digest = digest;
    row.bytes = sizeOf(content);
    save();
    const result = await this.drive.changeFile(
      this.root,
      { path: dest, content, base: current ?? null, opId: op },
      device,
      c.kind === "rename",
    );
    return finish(result);
  }
}
