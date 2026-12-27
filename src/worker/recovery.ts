import { type Store, type Item } from "./drive";
import { ensure, hash, key, SyncError, validID, type Entry } from "../shared/protocol";
import { WINDOW_MS, originalPath, type ArchiveReason, type Snapshot } from "../shared/conflicts";

type Backup = Snapshot & { root: string; source: string; folder: string; file: string; ready: boolean };
export interface StorageIO {
  fresh: (id: string) => Promise<Item>;
  allocate: () => Promise<string>;
  folder: () => Promise<string>;
  copy: (id: string, meta: Record<string, unknown>) => Promise<Item>;
  trash: (item: Item) => Promise<void>;
}
function ownsSnapshot(file: Item, b: Backup) {
  return (
    file.id === b.file &&
    file.ownedByMe === true &&
    file.shared === false &&
    file.parents?.length === 1 &&
    file.parents[0] === b.folder &&
    file.appProperties?.dvsType === "snapshot" &&
    file.appProperties?.dvsRoot === b.folder &&
    file.appProperties?.dvsSnapshot === b.id &&
    file.sha256Checksum === b.hash
  );
}
export class Recovery {
  constructor(
    private store: Store,
    private io: StorageIO,
    private now = () => Date.now(),
  ) {}
  private async maybe(id: string) {
    try {
      return await this.io.fresh(id);
    } catch (e) {
      if (e instanceof SyncError && e.code === "file_unavailable") return;
      throw e;
    }
  }
  async save(root: string, entry: Entry, operation: string, reason: ArchiveReason, side: Snapshot["side"]) {
    const snapshotId = await hash(JSON.stringify([root, entry.id, entry.hash, operation, side]));
    const key = "snapshot:" + snapshotId;
    const prior = this.store.get<Backup>(key);
    const folder = await this.io.folder();
    const createdAt = this.now();
    const b: Backup = prior ?? {
      id: snapshotId,
      root,
      source: entry.id,
      path: entry.path,
      hash: entry.hash,
      folder,
      file: await this.io.allocate(),
      ready: false,
      reason,
      side,
      createdAt,
      expiresAt: createdAt + WINDOW_MS,
    };
    ensure(b.folder === folder && b.expiresAt > createdAt, "archive_unavailable", 409);
    if (!prior) this.store.set(key, b);
    await this.store.schedule(b.expiresAt);
    let saved = prior ? await this.maybe(b.file) : undefined;
    if (!saved) {
      const name = entry.path.split("/").pop()!;
      const suffix = name.slice(name.lastIndexOf("."));
      const title =
        new Date(createdAt).toISOString().slice(0, 19).replaceAll(":", "-") +
        "-" +
        snapshotId.slice(0, 10) +
        "-" +
        [...name.slice(0, -suffix.length)].slice(0, 40).join("") +
        suffix;
      const meta = {
        id: b.file,
        name: title,
        parents: [folder],
        appProperties: { dvsType: "snapshot", dvsRoot: folder, dvsSnapshot: b.id },
      };
      try {
        saved = await this.io.copy(entry.id, meta);
      } catch (e) {
        if (!(e instanceof SyncError && e.code === "conflict")) throw e;
        saved = await this.io.fresh(b.file);
      }
    }
    ensure(ownsSnapshot(saved, b) && saved.trashed === false, "archive_mismatch", 409);
    if (!b.ready) {
      b.createdAt = this.now();
      b.expiresAt = b.createdAt + WINDOW_MS;
      b.ready = true;
      this.store.set(key, b);
    }
    return b.id;
  }
  page(root: string, cursor?: string, query = "") {
    ensure(typeof query === "string" && query.length <= 900);
    const needle = key(query.trim());
    const now = this.now();
    const rows = this.store
      .scan<Backup>("snapshot:")
      .filter((x) => x.ready && x.root === root && x.expiresAt > now)
      .filter((x) => !needle || key(x.path).includes(needle) || key(originalPath(x.path)).includes(needle))
      .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
    const index = cursor ? rows.findIndex((x) => x.id === cursor) + 1 : 0;
    ensure(!cursor || index > 0, "history_changed", 409);
    const page = rows.slice(index, index + 50);
    const versions = page.map(({ id, path, hash, createdAt, expiresAt, reason, side }) => ({
      id,
      path,
      hash,
      createdAt,
      expiresAt,
      reason,
      side,
    }));
    return { versions, next: index + page.length < rows.length ? page.at(-1)?.id : undefined };
  }
  async open(root: string, id: string) {
    ensure(validID(id));
    const b = this.store.get<Backup>("snapshot:" + id);
    ensure(b?.ready && b.root === root && b.expiresAt > this.now(), "archive_expired", 410);
    ensure(b.folder === (await this.io.folder()), "archive_unavailable", 409);
    const file = await this.io.fresh(b.file);
    ensure(ownsSnapshot(file, b) && file.trashed === false, "archive_mismatch", 409);
    return { file, record: b };
  }
  async expire() {
    const now = this.now();
    const all = this.store.scan<Backup>("snapshot:").sort((a, b) => a.expiresAt - b.expiresAt);
    const due = all.filter((b) => b.expiresAt <= now);
    for (const b of due.slice(0, 10)) {
      const item = await this.maybe(b.file);
      if (item && !item.trashed && ownsSnapshot(item, b) && b.folder === (await this.io.folder()))
        await this.io.trash(item);
      // A moved, edited or shared file is no longer an unmodified managed backup.
      this.store.del("snapshot:" + b.id);
    }
    const next = due.length > 10 ? now + 60000 : all.find((x) => x.expiresAt > now)?.expiresAt;
    if (next) await this.store.schedule(next);
  }
}
