import { App, MarkdownView, TFile, TFolder } from "obsidian";
import { ensure, safePath, MAX_SIZE } from "../shared/protocol";
import type { Disk } from "./engine";

export class ObsidianDisk implements Disk {
  constructor(
    private app: App,
    private active: () => boolean,
  ) {}
  accepts(path: string) {
    const cfg = this.app.vault.configDir;
    return safePath(path) && !path.startsWith(cfg + "/") && !path.startsWith("_Local/");
  }
  private check(path: string) {
    ensure(this.active(), "stopped", 409);
    ensure(this.accepts(path), "unsafe_path");
  }
  paths() {
    return this.app.vault
      .getMarkdownFiles()
      .filter((f) => this.accepts(f.path))
      .map((f) => f.path);
  }
  private file(path: string) {
    this.check(path);
    const f = this.app.vault.getAbstractFileByPath(path);
    ensure(f instanceof TFile && f.path === path, "local_changed", 409);
    ensure(f.stat.size <= MAX_SIZE, "too_large", 413);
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
  async create(path: string, content: string) {
    await this.prepare(path);
    await this.app.vault.create(path, content);
  }
  async replace(path: string, previous: string, next: string) {
    const f = this.file(path);
    await this.app.vault.process(f, (text) => {
      this.check(path);
      ensure(text === previous && f.path === path, "local_changed", 409);
      this.verifyOpen(f, previous);
      return next;
    });
  }
  async move(from: string, to: string, previous: string) {
    await this.prepare(to);
    const f = this.file(from);
    ensure((await this.read(from)) === previous, "local_changed", 409);
    this.check(to);
    await this.app.vault.rename(f, to);
  }
}
