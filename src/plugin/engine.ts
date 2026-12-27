import { mergeMarkdown } from "./merge";
import {
  sibling,
  type ConflictPair,
  type Listing,
  type Retired,
  type Resolution,
  type Outcome,
} from "../shared/conflicts";
import { compatible, equalBytes, isNote, limitFor, sizeOf, type Content } from "../shared/content";
import {
  MAX_FILES,
  SyncError,
  ensure,
  hash,
  key,
  randomId,
  safePath,
  validEntry,
  type Entry,
  type Mutation,
} from "../shared/protocol";

export interface Disk {
  paths(): string[];
  accepts?(path: string): boolean;
  knownHash?(path: string): string | undefined;
  readBase?(entry: Entry): Promise<string | undefined>;
  saveBase?(entry: Entry, text: string): Promise<void>;
  forgetBase?(id: string): Promise<void>;
  retire?(path: string, expected: Content): Promise<void>;
  read(path: string): Promise<Content>;
  create(path: string, content: Content): Promise<void>;
  replace(path: string, previous: Content, next: Content): Promise<void>;
  move(from: string, to: string, previous: Content): Promise<void>;
}
export interface Remote {
  list(): Promise<Entry[]>;
  center?(): Promise<Listing>;
  resolve?(d: Resolution): Promise<Outcome>;
  read(entry: Entry): Promise<Content>;
  write(change: Mutation): Promise<Entry>;
}
type Pending = { id: string; hash: string; base: Entry | null; path: string };
export type Problem = { path: string; code: string };
export type State = {
  records: Record<string, Entry>;
  renames: Record<string, string>;
  pending: Record<string, Pending>;
  conflicts: string[];
  pairs?: ConflictPair[];
  applying?: Record<string, { previous: string; result: string }>;
  lastMerge?: { at: number; path: string };
  problems: Problem[];
};
export const emptyState = (): State => ({
  records: {},
  renames: {},
  pending: {},
  conflicts: [],
  problems: [],
});
export type Report = {
  merged: number;
  sent: number;
  received: number;
  conflicts: number;
  problems: Problem[];
};
const checkContent = (path: string, content: Content) => {
  ensure(compatible(path, content), "not_text");
  ensure(sizeOf(content) <= limitFor(path), "too_large", 413);
};
export function renamed(state: State, from: string, to: string) {
  for (const record of Object.values(state.records)) {
    const current = state.renames[record.id] ?? record.path;
    if (current !== from && !current.startsWith(from + "/")) continue;
    const dest = (to + current.slice(from.length)).normalize("NFC");
    if (safePath(dest) && isNote(dest) === isNote(current)) state.renames[record.id] = dest;
  }
}
export class Engine {
  constructor(
    private disk: Disk,
    private remote: Remote,
    private state: State,
    private persist: () => Promise<void>,
  ) {}
  async sync(): Promise<Report> {
    const { disk, remote, state } = this;
    const report: Report = { merged: 0, sent: 0, received: 0, conflicts: 0, problems: [] };
    const listing = await remote.center?.();
    if (remote.center)
      ensure(
        listing?.protocol === 3 && Array.isArray(listing.conflicts) && Array.isArray(listing.retired),
        "upgrade_service",
        409,
      );
    const all = listing ? listing.entries : await remote.list();
    const applying = (state.applying ??= {});
    const pairs =
      listing?.conflicts.filter(
        (c) => (disk.accepts?.(c.main.path) ?? true) && (disk.accepts?.(c.variant.path) ?? true),
      ) ?? [];
    const saveBase = async (f: Entry, value: Content) => {
      if (typeof value === "string" && isNote(f.path) && disk.saveBase) await disk.saveBase(f, value);
    };
    ensure(Array.isArray(all) && all.every(validEntry), "invalid_manifest");
    const remoteFiles = all.filter((f) => disk.accepts?.(f.path) ?? true);
    const diskPaths = disk.paths();
    ensure(
      Array.isArray(remoteFiles) && remoteFiles.length <= MAX_FILES && diskPaths.length <= MAX_FILES,
      "library_too_large",
    );
    const local = new Map<string, string>(),
      byId = new Map<string, Entry>(),
      byName = new Map<string, Entry>();
    for (const path of diskPaths) {
      ensure(safePath(path), "unsafe_path");
      ensure(!local.has(key(path)), "duplicate_path");
      local.set(key(path), path);
    }
    for (const f of remoteFiles) {
      ensure(validEntry(f) && f.path.normalize("NFC") === f.path, "invalid_manifest");
      ensure(!byName.has(key(f.path)) && !byId.has(f.id), "duplicate_path");
      byId.set(f.id, f);
      byName.set(key(f.path), f);
    }
    // A retirement only applies to an exact synced ID, never to arbitrary
    // files with "(conflict)" in the name. Preserve post-resolution offline edits.
    const retiredIds = new Set<string>();
    const cleanup = async (row: Retired) => {
      const base = state.records[row.id];
      if (!base || !(disk.accepts?.(base.path) ?? true)) return;
      ensure(validEntry(base) && safePath(row.path) && row.id === base.id, "invalid_state");
      const from = state.renames[row.id] ?? base.path;
      const path = local.get(key(from));
      if (path && !byName.has(key(path))) {
        const live = await disk.read(path);
        const digest = await hash(live);
        if ((digest === row.hash || digest === base.hash) && from === base.path && disk.retire) {
          await disk.retire(path, live);
          local.delete(key(path));
        } else if (from === base.path) {
          const keep = sibling(path, "离线保留 " + digest.slice(0, 10));
          ensure(safePath(keep) && !local.has(key(keep)) && !byName.has(key(keep)), "name_taken", 409);
          await disk.move(path, keep, live);
          local.delete(key(path));
          local.set(key(keep), keep);
          diskPaths.push(keep);
        }
      }
      delete state.records[row.id];
      delete state.renames[row.id];
      delete applying[row.id];
      delete state.pending[key(base.path)];
      state.conflicts = state.conflicts.filter((p) => p !== base.path);
      await disk.forgetBase?.(row.id);
      await this.persist();
    };
    for (const row of listing?.retired ?? []) {
      if (!Object.hasOwn(state.records, row.id)) continue;
      retiredIds.add(row.id);
      try {
        await cleanup(row);
      } catch (e) {
        if (!(e instanceof SyncError)) throw e;
        report.problems.push({ path: row.path, code: e.code });
      }
    }
    const baselines = Object.values(state.records)
      .filter((r) => !retiredIds.has(r.id))
      .filter((r) => disk.accepts?.(r.path) ?? true);
    ensure(baselines.every(validEntry), "invalid_state");
    const absent = baselines.filter((r) => !byId.has(r.id));
    ensure(!absent.length || (absent.length < 5 && absent.length < baselines.length), "remote_loss");
    const reserved = new Set<string>();
    for (const row of listing?.retired ?? []) {
      const base = state.records[row.id];
      // Reserve the old path during this pass. Otherwise it would be re-uploaded.
      if (!byName.has(key(row.path)) && (retiredIds.has(row.id) || base)) reserved.add(key(row.path));
      if (base) reserved.add(key(base.path));
    }
    const problem = (path: string, code: string) => report.problems.push({ path, code });
    const guard = async (path: string, job: () => Promise<void>) => {
      try {
        await job();
      } catch (e) {
        if (
          e instanceof SyncError &&
          [
            "too_large",
            "file_unavailable",
            "not_text",
            "local_changed",
            "local_busy",
            "name_taken",
            "file_changed",
            "conflict",
            "write_uncertain",
            "duplicate_path",
            "conflict_changed",
            "already_resolved",
          ].includes(e.code)
        )
          problem(path, e.code);
        else throw e;
      }
    };
    const remember = async (f: Entry, previous?: string) => {
      state.records[f.id] = f;
      if (state.renames[f.id] === f.path || state.renames[f.id] === previous) delete state.renames[f.id];
      delete state.pending[key(f.path)];
      await this.persist();
    };
    const push = async (path: string, content: Content, base: Entry | null, conflictOf?: string) => {
      checkContent(path, content);
      const digest = await hash(content);
      const old = state.pending[key(path)];
      const op =
        old &&
        old.hash === digest &&
        old.base?.version === base?.version &&
        old.base?.id === base?.id &&
        old.path === path
          ? old
          : { hash: digest, base, id: randomId(), path };
      state.pending[key(path)] = op;
      await this.persist();
      const saved = await remote.write({ opId: op.id, path, content, base, conflictOf });
      ensure(
        validEntry(saved) &&
          saved.hash === digest &&
          saved.path === path &&
          (!base || base.id === saved.id),
        "invalid_receipt",
        503,
      );
      byId.set(saved.id, saved);
      byName.set(key(path), saved);
      await remember(saved);
      await saveBase(saved, content);
      report.sent++;
      return saved;
    };
    const fetchText = async (f: Entry) => {
      const text = await remote.read(f);
      checkContent(f.path, text);
      ensure((await hash(text)) === f.hash, "file_changed", 409);
      return text;
    };
    const retiredPaths = new Set(listing?.retired.map((r) => key(r.path)));
    const copyConflict = async (path: string, content: Content, f: Entry) => {
      const digest = await hash(content);
      const seed = f.id + ":" + f.hash + ":" + digest;
      let name = "";
      // Retrying an interrupted upload may reuse the original name. A previously
      // kept copy is an independent file even when its bytes are identical.
      for (let attempt = 0; attempt < 32; attempt++) {
        const candidate = sibling(
          path,
          "冲突 " + (await hash(attempt ? seed + ":" + attempt : seed)).slice(0, 12),
        ).normalize("NFC");
        const k = key(candidate),
          remoteFile = byName.get(k),
          localFile = local.get(k);
        if (retiredPaths.has(k)) continue;
        if (
          remoteFile &&
          listing &&
          !pairs.some((p) => !p.legacy && p.variant.id === remoteFile.id && p.main.id === f.id)
        )
          continue;
        if (remoteFile && remoteFile.hash !== digest) continue;
        if (localFile && !remoteFile && !state.conflicts.includes(candidate) && !state.pending[k]) continue;
        if (localFile && !equalBytes(await disk.read(localFile), content)) continue;
        name = candidate;
        break;
      }
      ensure(name, "name_taken", 409);
      ensure(safePath(name), "unsafe_path");
      const here = local.get(key(name)),
        there = byName.get(key(name));
      if (here) ensure(equalBytes(await disk.read(here), content), "name_taken");
      if (there) ensure(there.hash === digest, "name_taken");
      reserved.add(key(name));
      if (!here) {
        await disk.create(name, content);
        local.set(key(name), name);
      }
      if (!state.conflicts.includes(name)) state.conflicts.push(name);
      const variant = there ?? (await push(name, content, null, f.id));
      if (there) await remember(variant);
      if (!pairs.some((c) => c.variant.id === variant.id)) pairs.push({ main: f, variant });
      return variant;
    };
    const reconcile = async (f: Entry, base?: Entry) => {
      const oldName = base?.path ?? f.path,
        newLocal = state.renames[f.id] ?? oldName;
      const source = local.get(key(newLocal));
      if (!source) {
        if (base) {
          problem(newLocal, "missing_local");
          return;
        }
        const text = await fetchText(f);
        await disk.create(f.path, text);
        local.set(key(f.path), f.path);
        await remember(f);
        await saveBase(f, text);
        report.received++;
        return;
      }
      const localPath = source.normalize("NFC");
      if (
        base &&
        base.path === localPath &&
        f.path === localPath &&
        base.hash === f.hash &&
        disk.knownHash?.(source) === f.hash
      ) {
        if (base.version !== f.version || state.pending[key(f.path)]) await remember(f);
        return;
      }
      const content = await disk.read(source);
      checkContent(localPath, content);
      const bodyHash = await hash(content);
      if (bodyHash === f.hash && localPath === f.path) {
        delete applying[f.id];
        await saveBase(f, content);
        if (
          !base ||
          base.version !== f.version ||
          base.path !== f.path ||
          base.hash !== f.hash ||
          state.pending[key(f.path)]
        )
          await remember(f);
        return;
      }
      // If the previous write was acknowledged by Drive but its response was lost,
      // use that saved digest as the common base for newer local edits.
      const sent = state.pending[key(localPath)];
      if (
        sent &&
        sent.hash === f.hash &&
        sent.path === f.path &&
        (!sent.base || sent.base.id === f.id) &&
        bodyHash !== f.hash
      ) {
        await remember(f);
        await push(localPath, content, f);
        return;
      }
      const inflight = applying[f.id];
      if (
        inflight &&
        inflight.result === f.hash &&
        inflight.previous === bodyHash &&
        localPath === f.path
      ) {
        const confirmed = await fetchText(f);
        await disk.replace(source, content, confirmed);
        delete applying[f.id];
        await remember(f);
        await saveBase(f, confirmed);
        report.received++;
        return;
      }
      const changedHere = !base || base.hash !== bodyHash || base.path !== localPath;
      const changedThere = !base || base.hash !== f.hash || base.path !== f.path;
      if (changedHere && !changedThere) {
        if (byName.get(key(localPath)) && byName.get(key(localPath))?.id !== f.id) {
          problem(localPath, "name_taken");
          return;
        }
        await push(localPath, content, f);
        return;
      }
      if (localPath !== f.path && local.has(key(f.path)) && key(localPath) !== key(f.path)) {
        problem(localPath, "name_taken");
        return;
      }
      if (base && changedHere && changedThere) {
        // The path and bytes are independent fields. Combine a rename-only
        // change and a content-only change using the last confirmed baseline.
        const movedHere = base.path !== localPath,
          movedThere = base.path !== f.path;
        const editedHere = base.hash !== bodyHash,
          editedThere = base.hash !== f.hash;
        if (movedHere && !movedThere && (!editedHere || bodyHash === f.hash)) {
          const latest = bodyHash === f.hash ? content : await fetchText(f);
          if (bodyHash !== f.hash) await disk.replace(source, content, latest);
          await push(localPath, latest, f);
          return;
        }
        if (movedThere && !movedHere && !editedThere) {
          await disk.move(source, f.path, content);
          local.delete(key(source));
          local.set(key(f.path), f.path);
          await remember(f, localPath);
          await push(f.path, content, f);
          return;
        }
        if (movedHere && movedThere && localPath === f.path && !editedThere) {
          await push(f.path, content, f);
          return;
        }
      }
      const sameRenameOnly =
        base && base.path !== localPath && localPath === f.path && bodyHash === base.hash;
      const remoteText = bodyHash === f.hash ? content : await fetchText(f);
      if (changedHere && changedThere && !sameRenameOnly) {
        let merged: string | null = null;
        if (
          base &&
          base.path === localPath &&
          localPath === f.path &&
          typeof content === "string" &&
          typeof remoteText === "string" &&
          listing &&
          remote.resolve &&
          disk.retire
        ) {
          const common = await disk.readBase?.(base);
          if (common !== undefined && (await hash(common)) === base.hash)
            merged = mergeMarkdown(common, content, remoteText);
        }
        const variant = await copyConflict(localPath, content, f);
        if (merged !== null && remote.resolve) {
          const resultHash = await hash(merged);
          applying[f.id] = { previous: bodyHash, result: resultHash };
          await this.persist();
          const outcome = await remote.resolve({
            opId: randomId(),
            main: f,
            variant,
            choice: "auto",
            text: merged,
          });
          ensure(
            validEntry(outcome.main) &&
              validEntry(outcome.variant) &&
              outcome.choice === "auto" &&
              outcome.main.id === f.id &&
              outcome.main.path === f.path &&
              outcome.main.hash === resultHash &&
              outcome.variant.id === variant.id &&
              outcome.variant.path === variant.path &&
              outcome.variant.hash === variant.hash,
            "invalid_receipt",
            503,
          );
          if (bodyHash !== resultHash) await disk.replace(source, content, merged);
          delete applying[f.id];
          await remember(outcome.main);
          byId.set(outcome.main.id, outcome.main);
          await saveBase(outcome.main, merged);
          byName.delete(key(variant.path));
          await cleanup(variant);
          const index = pairs.findIndex((c) => c.variant.id === variant.id);
          if (index !== -1) pairs.splice(index, 1);
          state.lastMerge = { path: f.path, at: Date.now() };
          report.merged++;
          return;
        }
        report.conflicts++;
      }
      let dest = source;
      if (localPath !== f.path) {
        await disk.move(source, f.path, content);
        local.delete(key(source));
        local.set(key(f.path), f.path);
        dest = f.path;
      }
      if (bodyHash !== f.hash) await disk.replace(dest, content, remoteText);
      await remember(f, localPath);
      await saveBase(f, remoteText);
      report.received++;
    };
    for (const b of baselines) {
      const p = state.renames[b.id] ?? b.path;
      reserved.add(key(p));
      reserved.add(key(b.path));
      const f = byId.get(b.id);
      if (f) reserved.add(key(f.path));
      else problem(p, "missing_remote");
    }
    for (const base of baselines) {
      const f = byId.get(base.id);
      if (!f) continue;
      const p = state.renames[f.id] ?? base.path;
      if (byName.has(key(p)) && byName.get(key(p))!.id !== f.id) {
        problem(p, "name_taken");
        continue;
      }
      await guard(p, () => reconcile(f, base));
    }
    for (const f of remoteFiles) {
      if (state.records[f.id]) continue;
      if (reserved.has(key(f.path))) {
        problem(f.path, "name_taken");
        continue;
      }
      reserved.add(key(f.path));
      await guard(f.path, () => reconcile(f));
    }
    for (const path of diskPaths) {
      if (reserved.has(key(path)) || byName.has(key(path))) continue;
      await guard(path, async () => {
        await push(path.normalize("NFC"), await disk.read(path), null);
      });
    }
    if (listing) {
      state.pairs = pairs.map((p) => ({
        ...p,
        main: byId.get(p.main.id) ?? p.main,
        variant: byId.get(p.variant.id) ?? p.variant,
      }));
      state.conflicts = pairs.map((c) => c.variant.path);
    }
    state.problems = report.problems;
    await this.persist();
    return report;
  }
}
