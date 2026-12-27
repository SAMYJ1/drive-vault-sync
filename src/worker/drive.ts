import type { RecallIndex } from "./memory-index";
import { Decisions } from "./decisions";
import { originalPath, sibling } from "../shared/conflicts";
import { Recovery } from "./recovery";
import { isNote, mime, compatible, limitFor, sizeOf, type Content } from "../shared/content";
import { bytesOf } from "./bytes";
import {
  MAX_FILES,
  SyncError,
  ensure,
  hash,
  key,
  safePath,
  safeSegment,
  validEntry,
  validID,
  randomId,
  type Entry,
  type Action,
  type Library,
  type Mutation,
} from "../shared/protocol";

export interface Store {
  get<T>(k: string): T | undefined;
  set(k: string, v: unknown, expires?: number): void;
  del(k: string): void;
  transaction(f: () => void): void;
  scan<T>(prefix: string): T[];
  schedule(at: number): Promise<void>;
}
export type Item = {
  id: string;
  name: string;
  mimeType: string;
  parents?: string[];
  trashed?: boolean;
  ownedByMe?: boolean;
  shared?: boolean;
  version: string;
  size?: string;
  sha256Checksum?: string;
  appProperties?: Record<string, string>;
  etag?: string;
};
type Intent = {
  id: string;
  stamp: string;
  marker: string;
  path: string;
  hash: string;
  locks: string[];
  outcome?: Entry;
  priorNameLock?: string;
  create?: boolean;
  superseded?: boolean;
};
export type Tree = { entries: Entry[]; dirs: Map<string, string>; byId: Map<string, Item> };
const api = "https://www.googleapis.com/drive/v3/files";
const upload = "https://www.googleapis.com/upload/drive/v3/files";
const folder = "application/vnd.google-apps.folder";
const fields =
  "id,name,parents,mimeType,trashed,ownedByMe,shared,version,size,sha256Checksum,appProperties";
const minutes = 60 * 1000;
function isPrivate(x: Item) {
  return !!x && x.trashed === false && x.ownedByMe === true && x.shared === false;
}
function validRoot(x: Item) {
  return (
    isPrivate(x) &&
    x.mimeType === folder &&
    validID(x.id) &&
    safeSegment(x.name) &&
    x.appProperties?.dvsType === "vault" &&
    x.appProperties.dvsRoot === x.id
  );
}
const versionOf = (item: Item, path: string): Entry => {
  const v = { id: item.id, path, hash: item.sha256Checksum ?? "", version: item.version };
  ensure(validEntry(v), "missing_checksum", 503);
  return v;
};
function checkFile(x: Item, root: string) {
  ensure(
    isPrivate(x) &&
      x.appProperties?.dvsRoot === root &&
      x.appProperties.dvsType === (isNote(x.name) ? "note" : "attachment") &&
      !x.mimeType.startsWith("application/vnd.google-apps.") &&
      x.parents?.length === 1,
    "scope_changed",
    409,
  );
  ensure(
    x.size !== undefined && Number.isSafeInteger(Number(x.size)) && Number(x.size) >= 0,
    "file_changed",
    409,
  );
}
export class Drive {
  constructor(
    private access: string,
    private store: Store,
    readonly recallIndex?: RecallIndex,
  ) {}
  private async send(url: string, opts: RequestInit = {}) {
    const headers = new Headers(opts.headers);
    headers.set("Authorization", "Bearer " + this.access);
    let response: Response;
    try {
      response = await fetch(url, {
        ...opts,
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(opts.body instanceof ArrayBuffer ? 100000 : 25000),
      });
    } catch {
      throw new SyncError("drive_unavailable", 503);
    }
    if (!response.ok) {
      const status = response.status;
      if (status === 401) throw new SyncError("google_access_expired", 401);
      // A rejected quota request did not commit. Uncertain 5xx results stay journaled.
      if (status === 429) throw new SyncError("drive_busy", 429);
      if (status >= 500 || status === 408) throw new SyncError("drive_busy", 503);
      if (status === 403) {
        const e = (await response.json().catch(() => null)) as {
          error?: { errors?: { reason?: string }[] };
        } | null;
        if (e?.error?.errors?.some((v) => v.reason?.toLowerCase().includes("ratelimit")))
          throw new SyncError("drive_busy", 429);
        throw new SyncError("drive_access_denied", 403);
      }
      if (status === 404) throw new SyncError("file_unavailable", 409);
      if (status === 409 || status === 412) throw new SyncError("conflict", 409);
      throw new SyncError("drive_rejected", 422);
    }
    return response;
  }
  private async fresh(id: string): Promise<Item> {
    ensure(validID(id));
    const r = await this.send(api + "/" + id + "?" + new URLSearchParams({ fields }));
    return { ...((await r.json()) as Item), etag: r.headers.get("etag") ?? undefined };
  }
  private async query(q: string) {
    const items: Item[] = [];
    let pageToken = "";
    for (let n = 0; n < 30; n++) {
      const p = new URLSearchParams({
        spaces: "drive",
        corpora: "user",
        pageSize: "1000",
        q: "trashed = false and " + q,
        fields: "nextPageToken,incompleteSearch,files(" + fields + ")",
      });
      if (pageToken) p.set("pageToken", pageToken);
      const page = (await (await this.send(api + "?" + p)).json()) as {
        incompleteSearch?: boolean;
        nextPageToken?: string;
        files?: Item[];
      };
      ensure(!page.incompleteSearch && Array.isArray(page.files), "incomplete_list", 503);
      items.push(...page.files);
      ensure(items.length <= MAX_FILES, "library_too_large", 413);
      if (!page.nextPageToken) return items;
      pageToken = page.nextPageToken;
    }
    throw new SyncError("incomplete_list", 503);
  }
  private async id() {
    const data = (await (await this.send(api + "/generateIds?count=1&space=drive&type=files")).json()) as {
      ids?: string[];
    };
    ensure(validID(data.ids?.[0]), "drive_id_error", 503);
    return data.ids[0];
  }
  private async libraries(): Promise<Library[]> {
    const rows = await this.query("appProperties has { key='dvsType' and value='vault' }");
    return rows.filter(validRoot).map(({ id, name }) => ({ id, name }));
  }
  private async mkdir(name: string, root?: string, parent?: string) {
    const lock = "dir:" + (await hash(JSON.stringify([root, parent, key(name)])));
    const id = this.store.get<string>(lock) ?? (await this.id());
    this.store.set(lock, id);
    const appProperties = { dvsRoot: root ?? id, dvsType: root ? "dir" : "vault" };
    const opts = {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id,
        name,
        parents: parent ? [parent] : undefined,
        mimeType: folder,
        appProperties,
      }),
    };
    let item: Item;
    try {
      item = (await (await this.send(api + "?fields=" + encodeURIComponent(fields), opts)).json()) as Item;
    } catch (e) {
      if (!(e instanceof SyncError && e.code === "conflict")) throw e;
      item = await this.fresh(id);
    }
    ensure(
      item.id === id &&
        item.name === name &&
        isPrivate(item) &&
        item.mimeType === folder &&
        item.appProperties?.dvsRoot === (root ?? id) &&
        item.appProperties.dvsType === appProperties.dvsType &&
        (!parent || item.parents?.[0] === parent),
      "folder_changed",
      409,
    );
    return id;
  }
  private archiveFolder?: string;
  private async ensureArchive() {
    if (this.archiveFolder) return this.archiveFolder;
    const prior = this.store.get<string>("archive:folder");
    const id = prior ?? (await this.id());
    if (!prior) this.store.set("archive:folder", id);
    let current: Item | undefined;
    if (prior) {
      try {
        current = await this.fresh(id);
      } catch (e) {
        if (!(e instanceof SyncError && e.code === "file_unavailable")) throw e;
      }
    }
    if (!current) {
      const data = {
        id,
        name: "Drive Vault Sync · Recovery",
        mimeType: folder,
        appProperties: { dvsType: "recovery", dvsRoot: id },
      };
      current = (await (
        await this.send(api + "?fields=" + encodeURIComponent(fields), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(data),
        })
      ).json()) as Item;
    }
    ensure(
      current.id === id &&
        current.mimeType === folder &&
        isPrivate(current) &&
        current.appProperties?.dvsType === "recovery" &&
        current.appProperties?.dvsRoot === id,
      "archive_unavailable",
      409,
    );
    return (this.archiveFolder = id);
  }
  private async trash(item: Item) {
    const headers = new Headers({ "Content-Type": "application/json" });
    if (item.etag) headers.set("If-Match", item.etag);
    const file = (await (
      await this.send(api + "/" + item.id + "?fields=id,trashed", {
        method: "PATCH",
        headers,
        body: JSON.stringify({ trashed: true }),
      })
    ).json()) as Item;
    ensure(file.id === item.id && file.trashed, "archive_unavailable", 503);
  }
  recovery() {
    return new Recovery(this.store, {
      fresh: (id) => this.fresh(id),
      allocate: () => this.id(),
      folder: () => this.ensureArchive(),
      trash: (item) => this.trash(item),
      copy: async (id, meta) =>
        (await (
          await this.send(api + "/" + id + "/copy?fields=" + encodeURIComponent(fields), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(meta),
          })
        ).json()) as Item,
    });
  }
  private decisions(root: string, device: string) {
    const current = async (entry: Entry) => {
      const f = await this.fresh(entry.id);
      checkFile(f, root);
      ensure(
        f.sha256Checksum === entry.hash && f.name.normalize("NFC") === entry.path.split("/").pop(),
        "conflict_changed",
        409,
      );
      return f;
    };
    return new Decisions(root, this.store, this.recovery(), {
      tree: () => this.tree(root),
      read: async (e) => (await this.read(root, e)).content,
      head: async (e) => {
        const file = await current(e);
        await this.verifyPath(root, e, file);
      },
      write: async (change) => (await this.write(root, change, device, true)).entry,
      retire: async (entry) => {
        const file = await this.fresh(entry.id);
        if (file.trashed) return;
        checkFile(file, root);
        ensure(
          file.sha256Checksum === entry.hash && file.name.normalize("NFC") === entry.path.split("/").pop(),
          "variant_changed",
          409,
        );
        ensure(validRoot(await this.fresh(root)), "library_unavailable", 409);
        await this.verifyPath(root, entry, file);
        await this.trash(file);
        this.recallIndex?.forget(root, entry.id);
      },
    });
  }
  private async tree(root: string): Promise<Tree> {
    ensure(validID(root));
    ensure(validRoot(await this.fresh(root)), "library_unavailable", 409);
    const items = await this.query("appProperties has { key='dvsRoot' and value='" + root + "' }");
    const byId = new Map(items.map((x) => [x.id, x]));
    ensure(byId.size === items.length && byId.has(root), "incomplete_list", 503);
    const dirs = new Map([["", root]]),
      seen = new Set<string>(),
      entries: Entry[] = [];
    for (const item of items) {
      if (item.id === root) continue;
      let current = item;
      const segments: string[] = [];
      while (current.id !== root) {
        ensure(
          isPrivate(current) &&
            current.appProperties?.dvsRoot === root &&
            current.parents?.length === 1 &&
            safeSegment(current.name) &&
            segments.length < 16,
          "scope_changed",
          409,
        );
        segments.unshift(current.name);
        const parent = byId.get(current.parents[0]);
        ensure(parent && parent.mimeType === folder, "scope_changed", 409);
        current = parent;
      }
      const path = segments.join("/").normalize("NFC");
      ensure(!seen.has(key(path)), "duplicate_path", 409);
      seen.add(key(path));
      if (item.mimeType === folder) {
        ensure(item.appProperties?.dvsType === "dir", "scope_changed", 409);
        dirs.set(path, item.id);
      } else {
        checkFile(item, root);
        ensure(safePath(path), "unsafe_path", 409);
        if (!item.sha256Checksum) item.sha256Checksum = await hash(await this.download(item));
        entries.push(versionOf(item, path));
      }
    }
    return { entries, byId, dirs };
  }
  private async download(item: Item): Promise<Content> {
    const size = Number(item.size);
    ensure(size <= limitFor(item.name), "too_large", 413);
    const r = await this.send(api + "/" + item.id + "?alt=media");
    const data = await bytesOf(r, size);
    if (item.sha256Checksum) ensure((await hash(data)) === item.sha256Checksum, "file_changed", 409);
    if (!isNote(item.name)) return data;
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
    ensure(compatible(item.name, text), "not_text");
    return text;
  }
  private async verifyPath(root: string, requested: Entry, item: Item) {
    let parent = item.parents![0];
    const path = requested.path.split("/");
    ensure(item.name.normalize("NFC") === path.pop(), "file_changed", 409);
    while (path.length) {
      const dir = await this.fresh(parent);
      ensure(
        dir.mimeType === folder &&
          dir.appProperties?.dvsRoot === root &&
          dir.appProperties.dvsType === "dir" &&
          isPrivate(dir) &&
          dir.name.normalize("NFC") === path.pop() &&
          dir.parents?.length === 1,
        "scope_changed",
        409,
      );
      parent = dir.parents[0];
    }
    ensure(parent === root, "scope_changed", 409);
  }
  private async read(root: string, requested: Entry, allowMetadataChange = false) {
    ensure(validEntry(requested));
    ensure(validRoot(await this.fresh(root)), "library_unavailable", 409);
    const item = await this.fresh(requested.id);
    checkFile(item, root);
    ensure(
      item.version === requested.version || (allowMetadataChange && item.sha256Checksum === requested.hash),
      "file_changed",
      409,
    );
    await this.verifyPath(root, requested, item);
    const content = await this.download(item);
    ensure((await hash(content)) === requested.hash, "file_changed", 409);
    await this.recallIndex?.learn(root, requested, content);
    return { content };
  }
  private finish(intent: Intent, outcome: Entry) {
    const receipt = { ...intent, outcome };
    this.store.transaction(() => {
      this.store.set("op:" + intent.marker, receipt, Date.now() + 30 * 86400000);
      for (const lock of intent.locks) this.store.del(lock);
      // File searches can lag behind successful uploads. A second device must not
      // allocate another ID at a path just committed by the first one.
      this.store.set("recent:" + intent.locks[0], outcome.id, Date.now() + 10 * minutes);
      if (intent.priorNameLock && this.store.get<string>("recent:" + intent.priorNameLock) === outcome.id) {
        this.store.del("recent:" + intent.priorNameLock);
      }
    });
    return { entry: outcome };
  }
  private async recover(root: string, intent: Intent) {
    let item: Item;
    try {
      item = await this.fresh(intent.id);
    } catch (e) {
      if (e instanceof SyncError && e.code === "file_unavailable") return null;
      throw e;
    }
    checkFile(item, root);
    if (item.appProperties?.dvsOp === intent.marker && item.sha256Checksum === intent.hash) {
      const entry = versionOf(item, intent.path);
      const confirm = (await this.tree(root)).entries.find((x) => x.id === entry.id);
      ensure(confirm?.path === entry.path && confirm.version === entry.version, "file_changed", 409);
      return this.finish(intent, entry);
    }
  }
  private async write(root: string, c: Mutation, device: string, archived = false) {
    ensure(
      c &&
        safePath(c.path) &&
        c.path.normalize("NFC") === c.path &&
        validID(c.opId) &&
        compatible(c.path, c.content) &&
        (c.base === null || validEntry(c.base)),
    );
    ensure(sizeOf(c.content) <= limitFor(c.path), "too_large", 413);
    if (c.base) ensure(isNote(c.base.path) === isNote(c.path), "unsupported_conversion", 409);
    const marker = await hash(JSON.stringify([root, device, c.opId]));
    const dataHash = await hash(c.content);
    const stamp = await hash(
      JSON.stringify([
        c.path,
        c.base?.id,
        c.base?.version,
        c.base?.path,
        c.base?.hash,
        dataHash,
        ...(c.conflictOf ? [c.conflictOf] : []),
      ]),
    );
    const prev = this.store.get<Intent>("op:" + marker);
    if (prev) {
      ensure(prev.stamp === stamp, "op_reused", 422);
      ensure(!prev.superseded, "conflict", 409);
      if (prev.outcome) return { entry: prev.outcome };
      const done = await this.recover(root, prev);
      if (done) return done;
    }
    let reservation: Intent | undefined;
    const locks = ["path:" + root + ":" + key(c.path)];
    if (c.base) locks.push("note:" + root + ":" + c.base.id);
    for (const lock of locks) {
      const other = this.store.get<string>(lock);
      if (other && other !== marker) {
        const intent = this.store.get<Intent>("op:" + other);
        ensure(intent, "write_uncertain", 423);
        const recovered = await this.recover(root, intent);
        if (recovered) continue;
        // An unconfirmed NEW file may have been edited while the device was
        // offline. Reuse the exact preallocated ID only after Drive reports
        // that ID missing. A late create cannot replace another create at it.
        ensure(
          recovered === null && intent.create && !c.base && intent.path === c.path && !prev,
          "write_uncertain",
          423,
        );
        reservation = intent;
      }
    }
    const tree = await this.tree(root);
    if (c.conflictOf !== undefined) {
      const parent = tree.entries.find((f) => f.id === c.conflictOf);
      ensure(
        !c.base &&
          parent &&
          originalPath(c.path) !== c.path &&
          isNote(c.path) === isNote(parent.path) &&
          c.path.slice(c.path.lastIndexOf(".")).toLowerCase() ===
            parent.path.slice(parent.path.lastIndexOf(".")).toLowerCase(),
        "invalid_pair",
      );
    }
    if (c.base)
      ensure(
        this.store.get<{ both: boolean }>("closed:" + root + ":" + c.base.id)?.both !== false,
        "already_resolved",
        409,
      );
    const occupying = tree.entries.find((x) => key(x.path) === key(c.path));
    ensure(
      (!occupying || occupying.id === c.base?.id) &&
        ![...tree.dirs.keys()].some((p) => key(p) === key(c.path)),
      "conflict",
      409,
    );
    const recentId = this.store.get<string>("recent:" + locks[0]);
    ensure(!recentId || recentId === c.base?.id, "conflict", 409);
    let existing: Item | undefined;
    if (c.base) {
      const base = c.base,
        now = tree.entries.find((x) => x.id === base.id);
      ensure(
        now?.path === base.path && now.version === base.version && now.hash === base.hash,
        "conflict",
        409,
      );
      existing = tree.byId.get(base.id);
    }
    const parts = c.path.split("/"),
      name = parts.pop()!;
    let parent = root,
      dir = "";
    for (const segment of parts) {
      dir = dir ? dir + "/" + segment : segment;
      const existingDir = tree.dirs.get(dir);
      if (!existingDir)
        ensure(
          ![...tree.dirs.keys(), ...tree.entries.map((x) => x.path)].some((x) => key(x) === key(dir)),
          "duplicate_path",
          409,
        );
      parent = existingDir ?? (await this.mkdir(segment, root, parent));
    }
    const id = prev?.id ?? existing?.id ?? reservation?.id ?? (await this.id());
    const params = new URLSearchParams({ uploadType: "multipart", fields });
    const headers = new Headers();
    const meta: Record<string, unknown> = {
      name,
      mimeType: mime(c.path),
      appProperties: {
        dvsRoot: root,
        dvsType: isNote(c.path) ? "note" : "attachment",
        dvsOp: marker,
        ...(!existing || existing.appProperties?.dvsManaged === "3" ? { dvsManaged: "3" } : {}),
        ...(c.conflictOf
          ? {
              dvsConflictOf: c.conflictOf,
              dvsSource: [...(this.store.get<{ name: string }>("device:" + device)?.name || "")]
                .slice(0, 22)
                .join(""),
            }
          : {}),
        ...(existing?.appProperties?.dvsConflictOf
          ? {
              dvsConflictOf: existing.appProperties.dvsConflictOf,
              dvsSource: existing.appProperties.dvsSource ?? "",
            }
          : {}),
      },
    };
    if (existing) {
      const now = await this.fresh(id);
      checkFile(now, root);
      ensure(now.version === c.base!.version && now.parents![0] === existing.parents![0], "conflict", 409);
      if (!archived && c.base!.hash !== dataHash)
        await this.recovery().save(root, c.base!, marker, "edit", "main");
      if (now.etag) headers.set("If-Match", now.etag);
      if (parent !== now.parents![0]) {
        params.set("addParents", parent);
        params.set("removeParents", now.parents![0]);
      }
    } else Object.assign(meta, { id, parents: [parent] });
    const useSession = typeof c.content !== "string" && c.content.byteLength > 4 * 1024 * 1024;
    if (useSession) params.set("uploadType", "resumable");
    const target = upload + (existing ? "/" + id : "") + "?" + params;
    const method = existing ? "PATCH" : "POST";
    const media = mime(c.path)!;
    let body: BodyInit;
    if (useSession) {
      headers.set("Content-Type", "application/json; charset=UTF-8");
      headers.set("X-Upload-Content-Type", media);
      headers.set("X-Upload-Content-Length", String(sizeOf(c.content)));
      body = JSON.stringify(meta);
    } else {
      const boundary = "dvs_" + randomId();
      const prefix =
        "--" +
        boundary +
        "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" +
        JSON.stringify(meta) +
        "\r\n--" +
        boundary +
        "\r\nContent-Type: " +
        media +
        (isNote(c.path) ? "; charset=UTF-8" : "") +
        "\r\n\r\n";
      body = new Blob([prefix, c.content, "\r\n--" + boundary + "--\r\n"]);
      headers.set("Content-Type", "multipart/related; boundary=" + boundary);
    }
    const priorNameLock =
      c.base && key(c.base.path) !== key(c.path) ? "path:" + root + ":" + key(c.base.path) : undefined;
    const intent: Intent = {
      id,
      stamp,
      marker,
      path: c.path,
      hash: dataHash,
      locks,
      priorNameLock,
      create: !existing,
    };
    this.store.transaction(() => {
      if (reservation)
        this.store.set(
          "op:" + reservation.marker,
          { ...reservation, superseded: true },
          Date.now() + 30 * 86400000,
        );
      this.store.set("op:" + marker, intent);
      for (const lock of locks) this.store.set(lock, marker);
    });
    let out: Item;
    try {
      let r = await this.send(target, { headers, method, body });
      if (useSession) {
        // Upload the entire bounded attachment in one resumable-session PUT.
        // Interruptions are retried by the operation journal, never as a new file ID.
        const location = r.headers.get("location");
        ensure(location, "upload_session_invalid", 502);
        const next = new URL(location);
        ensure(
          next.origin === "https://www.googleapis.com" &&
            next.pathname.startsWith("/upload/drive/") &&
            !next.username &&
            !next.password,
          "upload_session_invalid",
          502,
        );
        r = await this.send(next.href, {
          method: "PUT",
          headers: { "Content-Type": media },
          body: c.content,
        });
      }
      out = (await r.json()) as Item;
    } catch (e) {
      if (e instanceof SyncError && e.status < 500) {
        if (e.code === "conflict") {
          const recovered = await this.recover(root, intent);
          if (recovered) return recovered;
        }
        this.store.transaction(() => {
          this.store.del("op:" + marker);
          for (const lock of locks) this.store.del(lock);
        });
      }
      throw e;
    }
    checkFile(out, root);
    if (!out.sha256Checksum) out.sha256Checksum = await hash(await this.download(out));
    ensure(
      out.id === id &&
        out.sha256Checksum === dataHash &&
        out.name === name &&
        out.parents![0] === parent &&
        out.appProperties?.dvsOp === marker,
      "write_uncertain",
      503,
    );
    const saved = this.finish(intent, versionOf(out, c.path));
    await this.recallIndex?.learn(root, saved.entry, c.content);
    return saved;
  }
  async run(a: Action, device: string) {
    if (a.kind === "libraries") return { libraries: await this.libraries() };
    if (a.kind === "createLibrary") {
      ensure(safeSegment(a.name) && a.name.length <= 70 && validID(a.opId));
      const name = a.name.normalize("NFC");
      const all = await this.libraries();
      const existing = all.filter((x) => key(x.name) === key(name));
      ensure(existing.length <= 1, "duplicate_path", 409);
      return { library: existing[0] ?? { name, id: await this.mkdir(name) } };
    }
    ensure("library" in a && validID(a.library));
    switch (a.kind) {
      case "history":
        ensure(validRoot(await this.fresh(a.library)), "library_unavailable", 409);
        return this.recovery().page(a.library, a.cursor, a.query);
      case "preview":
      case "restore": {
        if (a.kind === "restore") ensure(validID(a.opId));
        ensure(validRoot(await this.fresh(a.library)), "library_unavailable", 409);
        const { file, record } = await this.recovery().open(a.library, a.snapshot);
        ensure(isNote(record.path) === isNote(file.name), "archive_mismatch", 409);
        const content = await this.download(file);
        ensure((await hash(content)) === record.hash, "archive_mismatch", 409);
        if (a.kind === "preview") return { content };
        const path = sibling(record.path, "恢复 " + (await hash(a.opId)).slice(0, 10));
        return this.write(a.library, { opId: a.opId, path, content, base: null }, device);
      }
      case "resolve":
        return this.decisions(a.library, device).resolve(a.resolution, device);
      case "list": {
        const listing = await this.decisions(a.library, device).view(!!a.includeAttachments);
        return a.center ? listing : { entries: listing.entries };
      }
      case "read":
        return this.read(a.library, a.entry);
      case "write":
        return this.write(a.library, a.change, device);
      default:
        throw new SyncError("bad_action");
    }
  }
  // Agent reads must not run the sync engine's pending trash cleanup.
  async noteIndex(root: Library) {
    return this.fileIndex(root, false);
  }
  async fileIndex(root: Library, attachments = true) {
    const item = await this.fresh(root.id);
    ensure(validRoot(item) && item.name.normalize("NFC") === root.name, "library_unavailable", 409);
    const listing = await this.decisions(root.id, "notes").view(attachments, false);
    const blocked = new Set(listing.conflicts.map((c) => c.main.id));
    const variants = new Set(listing.conflicts.map((c) => c.variant.id));
    return {
      entries: listing.entries.filter(
        (e) =>
          (attachments || isNote(e.path)) &&
          !variants.has(e.id) &&
          (originalPath(e.path) === e.path ||
            this.store.get<{ both: boolean }>("closed:" + root.id + ":" + e.id)?.both === true),
      ),
      blocked,
    };
  }
  async openFile(root: Library, entry: Entry) {
    return (await this.read(root.id, entry, true)).content;
  }
  async changeFile(root: Library, change: Mutation, device: string, rename: boolean) {
    ensure(
      !change.conflictOf && (!change.base || rename === (change.path !== change.base.path)),
      "unsafe_path",
    );
    if (rename) {
      ensure(
        change.base &&
          change.base.hash === (await hash(change.content)) &&
          mime(change.base.path) === mime(change.path),
        "invalid_destination",
      );
      await this.recovery().save(root.id, change.base, change.opId, "rename", "main");
    } else ensure(!isNote(change.path), "not_binary");
    return (await this.write(root.id, change, device, rename)).entry;
  }
  async removeFile(root: Library, entry: Entry, device: string, op: string) {
    await this.decisions(root.id, device).remove(entry, op);
  }
  async readNote(root: Library, entry: Entry) {
    ensure(isNote(entry.path), "unsafe_path", 400);
    const { content } = await this.read(root.id, entry, true);
    ensure(typeof content === "string", "not_text");
    return content;
  }
  async writeNote(root: Library, change: Mutation, device: string) {
    ensure(
      isNote(change.path) && !change.conflictOf && (!change.base || change.base.path === change.path),
      "unsafe_path",
    );
    try {
      return (await this.write(root.id, change, device)).entry;
    } catch (e) {
      if (!change.base || !(e instanceof SyncError) || e.code !== "conflict") throw e;
      const { entries, blocked } = await this.noteIndex(root);
      const base = entries.find((x) => x.id === change.base!.id);
      ensure(base && base.path === change.path && base.hash === change.base.hash, "stale_revision", 409);
      ensure(!blocked.has(base.id), "open_conflict", 409);
      if (base.version === change.base.version) throw e;
      return (await this.write(root.id, { ...change, base }, device)).entry;
    }
  }
  async confirmNote(root: Library, device: string, opId: string, digest: string) {
    const marker = await hash(JSON.stringify([root.id, device, opId]));
    const saved = this.store.get<Intent>("op:" + marker);
    if (!saved || saved.superseded || saved.hash !== digest) return;
    if (saved.outcome) return saved.outcome;
    return (await this.recover(root.id, saved))?.entry;
  }
}
