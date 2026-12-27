import { hash, ensure, key, safePath, type Entry, type Library } from "../shared/protocol";
import { isNote, sizeOf, MAX_TEXT } from "../shared/content";
import { originalPath, WINDOW_MS } from "../shared/conflicts";
import type { Drive } from "./drive";
import { sourceContext } from "./memory";
import { VaultFiles } from "./vault-files";

export type NotesSession = { id: string; vault: Library; write: boolean; manage?: boolean };
export interface Journal {
  get<T>(k: string): T | undefined;
  set(k: string, v: unknown, expires: number): void;
}
type Create = { kind: "create"; text: string };
type Append = { kind: "append"; expected_revision: string; text: string };
type Edit = { kind: "edit"; expected_revision: string; old_text: string; new_text: string };
type Change = { path: string; operation_id: string } & (Create | Append | Edit);
type Receipt = { path: string; revision: string; operation_id: string; bytes: number; url: string };
type Memo = { stamp: string; digest: string; device: string; bytes: number; receipt?: Receipt };
// Drive also increments its numeric version for metadata-only changes. The
// client pins the identity, path and bytes. Drive.write still uses the latest
// server-side numeric version and conditional request for the actual update.
export const revision = (entry: Entry) => hash(JSON.stringify([entry.id, entry.path, entry.hash]));
export const address = (entry: Entry) =>
  "https://drive.google.com/file/d/" + encodeURIComponent(entry.id) + "/view";
function notePath(path: string) {
  ensure(safePath(path) && isNote(path) && path.normalize("NFC") === path, "unsafe_path");
}
function boundary(s: string, offset: number) {
  if (offset > 0 && offset < s.length && /[\uDC00-\uDFFF]/.test(s[offset])) return offset - 1;
  return offset;
}
function update(value: string, change: Append | Edit) {
  const nl = value.includes("\r\n") ? "\r\n" : "\n";
  const endlines = (s: string) => s.replace(/\r?\n/g, nl);
  if (change.kind === "append") {
    ensure(change.text.trim(), "empty_text");
    return (
      value +
      (value && !value.endsWith("\n") && !/^\r?\n/.test(change.text) ? nl : "") +
      endlines(change.text)
    );
  }
  ensure(change.old_text.length && change.new_text.trim(), "empty_text");
  const at = value.indexOf(change.old_text);
  ensure(at >= 0, "text_not_found");
  ensure(value.indexOf(change.old_text, at + 1) < 0, "ambiguous_text");
  return value.slice(0, at) + endlines(change.new_text) + value.slice(at + change.old_text.length);
}

export class Notes {
  constructor(
    private session: NotesSession,
    private journal: Journal,
    private drive: Drive,
  ) {}
  get files() {
    return new VaultFiles(this.session, this.journal, this.drive);
  }
  private get root() {
    return this.session.vault;
  }
  async current(path: string) {
    const { entries, blocked } = await this.drive.noteIndex(this.root);
    const f = entries.find((e) => e.path === path);
    if (!f) return;
    return {
      text: await this.drive.readNote(this.root, f),
      revision: await revision(f),
      conflict: blocked.has(f.id),
    };
  }
  async recall(args: {
    query: string;
    project?: string;
    area?: import("./memory-index").Area;
    limit?: number;
    warm_only?: boolean;
  }) {
    ensure(this.drive.recallIndex, "index_unavailable", 503);
    return this.drive.recallIndex.recall(this.drive, this.root, args);
  }
  async status() {
    const { entries, blocked } = await this.drive.noteIndex(this.root);
    return {
      vault: this.root.name,
      access: this.session.manage ? "manage" : this.session.write ? "read-write" : "read",
      notes: entries.length,
      file_management: !!this.session.manage,
      conflicts: blocked.size,
      history_days: 30,
    };
  }
  async search(query: string, offset: number, mode: "all" | "path", folder?: string) {
    if (folder)
      ensure(safePath(folder + "/example.md") && folder === folder.normalize("NFC"), "unsafe_path");
    const { entries, blocked } = await this.drive.noteIndex(this.root);
    const needle = key(query.trim());
    const inPath = (e: Entry) => key(e.path).includes(needle);
    const body = mode === "all" && needle.length > 0;
    const rows = entries
      .filter((e) => (!folder || e.path.startsWith(folder + "/")) && (body || inPath(e)))
      .sort((a, b) => Number(inPath(b)) - Number(inPath(a)) || a.path.localeCompare(b.path, "en"));
    const results = [];
    let scanned = 0,
      reads = 0;
    for (const e of rows.slice(offset)) {
      let excerpt: string | undefined;
      if (!inPath(e)) {
        // Limit Drive requests, including parent verification for deep paths.
        const cost = 2 + e.path.split("/").length;
        if (reads + cost > 26) break;
        reads += cost;
        const value = await this.drive.readNote(this.root, e);
        const index = key(value).indexOf(needle);
        scanned++;
        if (index < 0) continue;
        excerpt = value.slice(boundary(value, Math.max(0, index - 65)), boundary(value, index + 130));
      } else scanned++;
      results.push({
        id: e.path,
        title: e.path.split("/").pop()!.slice(0, -3),
        url: address(e),
        conflict: blocked.has(e.id),
        ...(excerpt ? { excerpt } : {}),
      });
      if (results.length >= 25) break;
    }
    return { results, scanned, next_offset: offset + scanned < rows.length ? offset + scanned : null };
  }
  async fetch(id: string, offset: number, expected?: string) {
    notePath(id);
    const { entries, blocked } = await this.drive.noteIndex(this.root);
    const e = entries.find((x) => x.path === id);
    ensure(e, "note_not_found", 404);
    const rev = await revision(e);
    ensure((offset === 0 || expected) && (!expected || expected === rev), "stale_revision", 409);
    const s = await this.drive.readNote(this.root, e);
    ensure(offset <= s.length && boundary(s, offset) === offset, "invalid_offset");
    const end = boundary(s, Math.min(s.length, offset + 24000));
    return {
      id,
      ...sourceContext(id, s),
      title: id.split("/").pop()!.slice(0, -3),
      url: address(e),
      revision: rev,
      conflict: blocked.has(e.id),
      text: s.slice(offset, end),
      next_offset: end < s.length ? end : null,
    };
  }
  async change(c: Change) {
    ensure(this.session.write, "read_only", 403);
    notePath(c.path);
    const op = await hash(JSON.stringify(["agent", this.root.id, c.operation_id]));
    const memoKey = "notes-op:" + op;
    const stamp = await hash(JSON.stringify(c));
    const prior = this.journal.get<Memo>(memoKey);
    ensure(!prior || prior.stamp === stamp, "operation_reused", 409);
    const { entries, blocked } = await this.drive.noteIndex(this.root);
    if (prior?.receipt) return { ...prior.receipt, replayed: true };
    const device = prior?.device ?? this.session.id;
    const record = async (saved: Entry, digest: string, bytes: number) => {
      ensure(saved.hash === digest && saved.path === c.path, "write_uncertain", 503);
      const receipt = {
        path: saved.path,
        revision: await revision(saved),
        bytes,
        operation_id: c.operation_id,
        url: address(saved),
      };
      this.journal.set(memoKey, { stamp, digest, device, bytes, receipt }, Date.now() + WINDOW_MS);
      return receipt;
    };
    if (prior) {
      const known = await this.drive.confirmNote(this.root, device, op, prior.digest);
      if (known) return { ...(await record(known, prior.digest, prior.bytes)), replayed: true };
    }
    const existing = entries.find((x) => key(x.path) === key(c.path));
    let content: string;
    if (c.kind === "create") {
      ensure(originalPath(c.path) === c.path, "unsafe_path");
      ensure(!existing, "note_exists", 409);
      ensure(c.text.trim(), "empty_text");
      content = c.text;
    } else {
      ensure(existing && existing.path === c.path, "note_not_found", 404);
      ensure(!blocked.has(existing.id), "open_conflict", 409);
      ensure(c.expected_revision === (await revision(existing)), "stale_revision", 409);
      const before = await this.drive.readNote(this.root, existing);
      content = update(before, c);
      ensure(content !== before, "unchanged", 409);
    }
    const bytes = sizeOf(content);
    ensure(!content.includes("\0") && content.trim(), "empty_text");
    ensure(bytes <= MAX_TEXT, "too_large", 413);
    const digest = await hash(content);
    this.journal.set(memoKey, { stamp, device, digest, bytes }, Date.now() + WINDOW_MS);
    const saved = await this.drive.writeNote(
      this.root,
      { path: c.path, base: existing ?? null, opId: op, content },
      device,
    );
    return record(saved, digest, bytes);
  }
}
