import { App, MarkdownView, TFile, TFolder } from "obsidian";
import { ensure, safePath, hash, validID, type Entry } from "../shared/protocol";
import { compatible, equalBytes, isNote, limitFor, type Content } from "../shared/content";
import type { Disk } from "./engine";

export class ObsidianDisk implements Disk {
  private cached = new Map<string, { size: number; mtime: number; at: number; digest: string }>();
  invalidate(path?: string) {
    if (path) this.cached.delete(path);
    else this.cached.clear();
  }
  knownHash(path: string) {
    if (isNote(path)) return;
    const item = this.cached.get(path),
      file = this.file(path);
    if (
      item &&
      Date.now() - item.at < 600000 &&
      file.stat.size === item.size &&
      file.stat.mtime === item.mtime
    )
      return item.digest;
  }
  constructor(
    private app: App,
    private active: () => boolean,
    private attachments: () => boolean = () => true,
  ) {}
  accepts(path: string) {
    const cfg = this.app.vault.configDir;
    return (
      safePath(path) &&
      (this.attachments() || isNote(path)) &&
      !path.startsWith(cfg + "/") &&
      !path.startsWith("_Local/")
    );
  }
  private check(path: string) {
    ensure(this.active(), "stopped", 409);
    ensure(this.accepts(path), "unsafe_path");
  }
  paths() {
    return this.app.vault
      .getFiles()
      .filter((f) => this.accepts(f.path))
      .map((f) => f.path);
  }
  private file(path: string) {
    this.check(path);
    const f = this.app.vault.getAbstractFileByPath(path);
    ensure(f instanceof TFile && f.path === path, "local_changed", 409);
    ensure(f.stat.size <= limitFor(path), "too_large", 413);
    return f;
  }
  private verifyOpen(f: TFile, expected: string) {
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view;
      if (view instanceof MarkdownView && view.file === f && view.editor)
        ensure(
          view.editor.getValue().replace(/\r\n/g, "\n") === expected.replace(/\r\n/g, "\n"),
          "local_busy",
          409,
        );
    }
  }
  async read(path: string) {
    const f = this.file(path);
    if (!isNote(path)) {
      const { size, mtime } = f.stat;
      const bytes = await this.app.vault.readBinary(f);
      const digest = await hash(bytes);
      ensure(
        f.path === path && bytes.byteLength === size && f.stat.size === size && f.stat.mtime === mtime,
        "local_changed",
        409,
      );
      this.cached.set(path, { size, mtime, at: Date.now(), digest });
      return bytes;
    }
    const value = await this.app.vault.read(f);
    this.verifyOpen(f, value);
    return value;
  }
  private async prepare(path: string) {
    this.check(path);
    let prefix = "";
    for (const part of path.split("/").slice(0, -1)) {
      prefix += (prefix ? "/" : "") + part;
      const existing = this.app.vault.getAbstractFileByPath(prefix);
      if (existing) ensure(existing instanceof TFolder && existing.path === prefix, "name_taken", 409);
      else {
        ensure(this.active(), "stopped");
        await this.app.vault.createFolder(prefix);
      }
    }
    ensure(
      !this.app.vault.getAbstractFileByPath(path) && !(await this.app.vault.adapter.exists(path)),
      "name_taken",
      409,
    );
    this.check(path);
  }
  async create(path: string, content: Content) {
    await this.prepare(path);
    ensure(compatible(path, content), "unsafe_path");
    if (typeof content === "string") await this.app.vault.create(path, content);
    else {
      const file = await this.app.vault.createBinary(path, content);
      ensure(equalBytes(await this.app.vault.readBinary(file), content), "local_changed", 409);
    }
  }
  async replace(path: string, previous: Content, next: Content) {
    const f = this.file(path);
    ensure(compatible(path, previous) && compatible(path, next), "unsafe_path");
    if (typeof next !== "string") {
      // Vault.process is text-only. Check the on-disk bytes again after the network wait.
      const live = await this.app.vault.readBinary(f);
      this.check(path);
      ensure(f.path === path && equalBytes(live, previous), "local_changed", 409);
      await this.app.vault.modifyBinary(f, next);
      ensure(equalBytes(await this.app.vault.readBinary(f), next), "local_changed", 409);
      this.invalidate(path);
      return;
    }
    ensure(typeof previous === "string");
    await this.app.vault.process(f, (text) => {
      this.check(path);
      ensure(text === previous && f.path === path, "local_changed", 409);
      this.verifyOpen(f, previous);
      return next;
    });
  }
  private baseHashes = new Map<string, string>();
  private get baseFolder() {
    return this.app.vault.configDir + "/plugins/drive-vault-sync/bases";
  }
  private basePath(id: string) {
    ensure(validID(id), "invalid_state");
    return this.baseFolder + "/" + id + ".txt";
  }
  async readBase(entry: Entry) {
    // A missing or corrupted previous version always falls back to manual review.
    try {
      const text = await this.app.vault.adapter.read(this.basePath(entry.id));
      if ((await hash(text)) === entry.hash) return text;
    } catch {}
    this.baseHashes.delete(entry.id);
    return undefined;
  }
  async saveBase(entry: Entry, text: string) {
    if (!this.active() || this.baseHashes.get(entry.id) === entry.hash) return;
    try {
      const a = this.app.vault.adapter;
      if (!(await a.exists(this.baseFolder))) await a.mkdir(this.baseFolder);
      if (!this.baseHashes.has(entry.id) && (await this.readBase(entry)) === text) {
        this.baseHashes.set(entry.id, entry.hash);
        return;
      }
      if ((await hash(text)) !== entry.hash) return;
      await a.write(this.basePath(entry.id), text);
      this.baseHashes.set(entry.id, entry.hash);
    } catch {
      this.baseHashes.delete(entry.id);
    }
  }
  async forgetBase(id: string) {
    this.baseHashes.delete(id);
    const path = this.basePath(id),
      a = this.app.vault.adapter;
    if (await a.exists(path)) await a.remove(path);
  }
  async retire(path: string, expected: Content) {
    const f = this.file(path);
    const data = await this.read(path);
    this.check(path);
    ensure(f.path === path && equalBytes(data, expected), "local_changed", 409);
    await this.app.vault.trash(f, false);
    this.invalidate(path);
  }
  async move(from: string, to: string, previous: Content) {
    await this.prepare(to);
    const f = this.file(from);
    ensure(equalBytes(await this.read(from), previous), "local_changed", 409);
    this.check(to);
    await this.app.vault.rename(f, to);
  }
}
