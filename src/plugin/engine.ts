import {
  MAX_FILES,
  MAX_SIZE,
  SyncError,
  encoder,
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
  read(path: string): Promise<string>;
  create(path: string, content: string): Promise<void>;
  replace(path: string, previous: string, next: string): Promise<void>;
  move(from: string, to: string, previous: string): Promise<void>;
}
export interface Remote {
  list(): Promise<Entry[]>;
  read(entry: Entry): Promise<string>;
  write(change: Mutation): Promise<Entry>;
}
type Pending = { id: string; hash: string; base: Entry | null; path: string };
export type Problem = { path: string; code: string };
export type State = {
  records: Record<string, Entry>;
  renames: Record<string, string>;
  pending: Record<string, Pending>;
  conflicts: string[];
  problems: Problem[];
};
export const emptyState = (): State => ({
  records: {},
  renames: {},
  pending: {},
  conflicts: [],
  problems: [],
});
export type Report = { sent: number; received: number; conflicts: number; problems: Problem[] };
const checkText = (content: string) => {
  ensure(typeof content === "string" && !content.includes("\0"), "not_text");
  ensure(encoder.encode(content).length <= MAX_SIZE, "too_large", 413);
};
export function renamed(state: State, from: string, to: string) {
  for (const record of Object.values(state.records)) {
    const current = state.renames[record.id] ?? record.path;
    if (current !== from && !current.startsWith(from + "/")) continue;
    const dest = (to + current.slice(from.length)).normalize("NFC");
    if (safePath(dest)) state.renames[record.id] = dest;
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
    const report: Report = { sent: 0, received: 0, conflicts: 0, problems: [] };
    const remoteFiles = await remote.list();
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
    const baselines = Object.values(state.records);
    ensure(baselines.every(validEntry), "invalid_state");
    const absent = baselines.filter((r) => !byId.has(r.id));
    ensure(!absent.length || (absent.length < 5 && absent.length < baselines.length), "remote_loss");
    const reserved = new Set<string>();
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
    const push = async (path: string, content: string, base: Entry | null) => {
      checkText(content);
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
      const saved = await remote.write({ opId: op.id, path, content, base });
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
      report.sent++;
    };
    const fetchText = async (f: Entry) => {
      const text = await remote.read(f);
      checkText(text);
      ensure((await hash(text)) === f.hash, "file_changed", 409);
      return text;
    };
    const copyConflict = async (path: string, content: string, f: Entry) => {
      const suffix = " (冲突 " + (await hash(f.id + ":" + f.version + ":" + content)).slice(0, 12) + ").md";
      const parts = path.split("/");
      let title = parts.pop()!.slice(0, -3);
      while (encoder.encode(title + suffix).length > 230) title = Array.from(title).slice(0, -1).join("");
      const name = [...parts, title + suffix].join("/").normalize("NFC");
      ensure(safePath(name), "unsafe_path");
      const here = local.get(key(name)),
        there = byName.get(key(name));
      if (here) ensure((await disk.read(here)) === content, "name_taken");
      if (there) ensure(there.hash === (await hash(content)), "name_taken");
      reserved.add(key(name));
      if (!here) {
        await disk.create(name, content);
        local.set(key(name), name);
      }
      if (!state.conflicts.includes(name)) state.conflicts.push(name);
      if (!there) await push(name, content, null);
      else await remember(there);
      report.conflicts++;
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
        report.received++;
        return;
      }
      const localPath = source.normalize("NFC");
      const content = await disk.read(source);
      checkText(content);
      const bodyHash = await hash(content);
      if (bodyHash === f.hash && localPath === f.path) {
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
      if (changedHere && changedThere) await copyConflict(localPath, content, f);
      const remoteText = bodyHash === f.hash ? content : await fetchText(f);
      let dest = source;
      if (localPath !== f.path) {
        await disk.move(source, f.path, content);
        local.delete(key(source));
        local.set(key(f.path), f.path);
        dest = f.path;
      }
      if (bodyHash !== f.hash) await disk.replace(dest, content, remoteText);
      await remember(f, localPath);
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
    state.problems = report.problems;
    await this.persist();
    return report;
  }
}
