import { Center } from "./center";
import type { Snapshot, Resolution } from "../shared/conflicts";
import { isNote } from "../shared/content";
import { App, Modal, Notice, Platform, Plugin, PluginSettingTab, Setting, TFile } from "obsidian";
import {
  SyncError,
  hash,
  ensure,
  validEntry,
  randomId,
  LOGIN_ACTION,
  type Link,
  type Library,
  type Device,
} from "../shared/protocol";
import { Client, checkOrigin } from "./client";
import { Engine, emptyState, renamed, type State } from "./engine";
import { ObsidianDisk } from "./disk";
import { describe, messages } from "./messages";

const secretID = "drive-vault-sync-device",
  loginID = "drive-vault-sync-pending";
const testName = "DriveSyncLab";
type PendingLogin = { tx: string; origin: string; verifier: string; until: number };
type Settings = {
  attachments?: boolean;
  deviceName?: string;
  origin: string;
  auto: boolean;
  account?: string;
  library?: Library;
  state: State;
  dirty: boolean;
  last?: number;
};
class Confirm extends Modal {
  constructor(
    app: App,
    private title: string,
    private text: string,
    private ok: string,
    private proceed: () => void,
  ) {
    super(app);
  }
  onOpen() {
    this.titleEl.setText(this.title);
    this.contentEl.createEl("p", { text: this.text });
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText("取消").onClick(() => this.close()))
      .addButton((b) =>
        b
          .setCta()
          .setButtonText(this.ok)
          .onClick(() => {
            this.close();
            this.proceed();
          }),
      );
  }
  onClose() {
    this.contentEl.empty();
  }
}
class VaultPlugin extends Plugin {
  prefs!: Settings;
  disk!: ObsidianDisk;
  private tab!: SyncTab;
  private badge!: HTMLElement;
  private ribbon!: HTMLElement;
  client?: Client;
  choices: Library[] = [];
  devices: Device[] = [];
  grant?: { renewed?: number; expiresAt?: number; needsLogin?: boolean };
  message = "尚未连接";
  running = false;
  private activeSync?: Promise<void>;
  private alive = true;
  private ready = false;
  private disabled = false;
  private dirtyAt = 0;
  private generation = 0;
  private timer?: number;
  private failures = 0;
  private retryAfter = 0;
  private requestAgain = false;
  private saves = Promise.resolve();
  private applyingLogin = false;
  private center?: Center;
  get lab() {
    return __LAB_ONLY__;
  }
  private get storage() {
    return this.app.secretStorage;
  }
  private readSecret<T>(id: string) {
    try {
      const raw = this.storage.getSecret(id);
      if (raw) return JSON.parse(raw) as T;
    } catch {}
  }
  persist() {
    const data = JSON.parse(JSON.stringify(this.prefs));
    const write = this.saves.then(() => this.saveData(data));
    this.saves = write.catch(() => {
      this.status("无法保存同步记录，请检查本地存储");
    });
    return write;
  }
  async onload() {
    const stored = (await this.loadData()) as Settings | null;
    this.prefs = stored ?? { origin: __ORIGIN__, state: emptyState(), auto: true, dirty: false };
    // A general upgrade must not start uploading existing attachments silently.
    this.prefs.attachments ??= !stored || this.lab;
    this.disk = new ObsidianDisk(
      this.app,
      () => this.alive,
      () => !!this.prefs.attachments,
    );
    if (this.lab && this.app.vault.getName() !== testName) {
      new Notice("测试版仅能在 DriveSyncLab 测试库启用，未读取或同步本库。");
      this.disabled = true;
      return;
    }
    this.tab = new SyncTab(this.app, this);
    this.addSettingTab(this.tab);
    this.badge = this.addStatusBarItem();
    this.ribbon = this.addRibbonIcon("cloud", "Drive 同步", () => this.manual());
    this.registerDomEvent(this.badge, "click", () =>
      this.prefs.state.conflicts.length ? this.openCenter() : this.manual(),
    );
    this.addCommand({ id: "sync-now", name: "立即同步", callback: () => this.manual() });
    this.addCommand({
      id: "connect-drive",
      name: "使用 Google 登录",
      callback: () => this.action(() => this.login()),
    });
    this.addCommand({ id: "conflict-center", name: "冲突管理中心", callback: () => this.openCenter() });
    this.addCommand({ id: "status", name: "查看同步状态", callback: () => this.showStatus() });
    this.registerObsidianProtocolHandler(LOGIN_ACTION, (p) =>
      this.action(() => this.complete(p.tx, p.ticket)),
    );
    this.registerDomEvent(window, "online", () => this.wake());
    this.registerDomEvent(window, "focus", () => this.wake());
    this.registerDomEvent(document, "visibilitychange", () => {
      if (document.hidden) {
        if (this.prefs.dirty && this.prefs.auto) void this.sync(false, true);
      } else this.wake();
    });
    this.registerInterval(window.setInterval(() => this.wake(), 60000));
    this.app.workspace.onLayoutReady(() => {
      if (!this.alive) return;
      this.ready = true;
      const saved = this.readSecret<Link & { origin: string }>(secretID);
      if (saved && saved.origin === this.prefs.origin && saved.account === this.prefs.account) {
        this.client = new Client(checkOrigin(saved.origin), saved);
        this.status(this.prefs.library ? "等待检查" : "请选择云端笔记库");
      } else this.status(this.prefs.account ? "需要重新登录" : "尚未连接");
      this.registerEvent(
        this.app.vault.on("create", (f) => {
          if (f instanceof TFile) this.changed(f.path);
        }),
      );
      this.registerEvent(this.app.vault.on("modify", (f) => this.changed(f.path)));
      this.registerEvent(this.app.vault.on("delete", (f) => this.changed(f.path)));
      this.registerEvent(
        this.app.vault.on("rename", (f, old) => {
          if (!this.prefs.library) return;
          renamed(this.prefs.state, old, f.path);
          this.changed(f.path, true);
        }),
      );
      if (this.client && !this.prefs.library) this.action(() => this.refresh());
      this.wake();
    });
  }
  onunload() {
    this.alive = false;
    this.center?.close();
    window.clearTimeout(this.timer);
  }
  action(run: () => Promise<void>) {
    void run().catch((e) => {
      this.status(describe(e));
      new Notice(this.message);
    });
  }
  status(text: string) {
    this.message = text;
    this.badge?.setText("Drive · " + text);
    this.ribbon?.setAttribute("aria-label", "Drive · " + text);
    this.tab?.update();
  }
  summary() {
    const entries = Object.values(this.prefs.state.records);
    const notes = entries.filter((x) => isNote(x.path)).length;
    return notes + " 篇笔记 · " + (entries.length - notes) + " 个附件";
  }
  showStatus() {
    const modal = new Modal(this.app);
    modal.titleEl.setText("Drive Vault Sync");
    modal.contentEl.createEl("p", { text: this.message });
    this.details(modal.contentEl);
    new Setting(modal.contentEl).addButton((b) =>
      b
        .setCta()
        .setButtonText("立即同步")
        .onClick(() => {
          modal.close();
          this.manual();
        }),
    );
    modal.open();
  }
  details(container: HTMLElement) {
    const p = this.prefs,
      s = p.state;
    if (p.last)
      container.createEl("p", {
        text: "最近完整检查 · " + new Date(p.last).toLocaleString(),
        cls: "dvs-muted",
      });
    for (const warning of s.problems.slice(0, 16)) {
      container.createDiv({
        text: warning.path + " · " + (messages[warning.code] ?? warning.code),
        cls: "dvs-warning",
      });
    }
    if (s.problems.length > 16)
      container.createDiv({ text: "另有 " + (s.problems.length - 16) + " 项需要处理" });
    if (p.library) {
      const n = s.pairs?.length ?? s.conflicts.length;
      new Setting(container)
        .setName("冲突管理中心")
        .setDesc(
          n ? String(n) + " 项待处理 · 可恢复最近 30 天的版本" : "暂无待处理冲突 · 可恢复最近 30 天的版本",
        )
        .addButton((b) => b.setButtonText("打开冲突管理中心").onClick(() => this.openCenter()));
      if (s.lastMerge)
        container.createDiv({ cls: "dvs-muted", text: "最近自动合并 · " + s.lastMerge.path });
    }
  }
  openCenter() {
    if (!this.client || !this.prefs.library) {
      new Notice("请先连接云端笔记库");
      return;
    }
    if (!this.center) {
      this.center = new Center(this.app, this, () => {
        this.center = undefined;
      });
      this.center.open();
    }
    return this.center;
  }
  remote() {
    ensure(this.client && this.prefs.library && this.alive, "login_required", 401);
    return this.client.remote(this.prefs.library, !!this.prefs.attachments);
  }
  async refreshIssues() {
    if (this.activeSync) return this.activeSync;
    ensure(!this.running, "busy");
    await this.sync(true);
  }
  private async exclusive<T>(work: () => Promise<T>) {
    // A periodic scan can begin between selection and confirmation. Let it
    // finish, then revalidate the current pair before committing the choice.
    while (this.activeSync) await this.activeSync;
    ensure(this.alive, "stopped");
    ensure(!this.running, "busy");
    this.running = true;
    let result: T;
    try {
      result = await work();
    } finally {
      this.running = false;
    }
    await this.sync(true);
    return result;
  }
  async resolveIssue(d: Resolution) {
    return this.exclusive(async () => {
      const pair = this.prefs.state.pairs?.find((pair) => pair.variant.id === d.variant.id);
      ensure(pair, "already_resolved", 409);
      ensure(
        pair.main.id === d.main.id &&
          pair.main.path === d.main.path &&
          pair.main.hash === d.main.hash &&
          pair.variant.path === d.variant.path &&
          pair.variant.hash === d.variant.hash,
        "conflict_changed",
        409,
      );
      for (const entry of [d.main, d.variant]) {
        const content = await this.disk.read(entry.path);
        ensure((await hash(content)) === entry.hash, "conflict_changed", 409);
      }
      const outcome = await this.remote().resolve(d);
      const expected =
        d.choice === "variant" ? d.variant.hash : d.text !== undefined ? await hash(d.text) : d.main.hash;
      ensure(
        validEntry(outcome.main) &&
          validEntry(outcome.variant) &&
          outcome.main.id === d.main.id &&
          outcome.main.path === d.main.path &&
          outcome.main.hash === expected &&
          outcome.variant.id === d.variant.id &&
          outcome.variant.hash === d.variant.hash &&
          outcome.variant.path === d.variant.path &&
          outcome.choice === d.choice,
        "invalid_receipt",
        503,
      );
      return outcome;
    });
  }
  async restore(version: Snapshot, opId: string) {
    ensure(this.disk.accepts(version.path), "attachment_disabled");
    return this.exclusive(async () => {
      const copy = await this.remote().restore(version.id, opId);
      ensure(
        validEntry(copy) && copy.hash === version.hash && copy.path !== version.path,
        "invalid_receipt",
        503,
      );
      return copy;
    });
  }
  private wake() {
    if (
      !this.ready ||
      !this.prefs.auto ||
      (Platform.isMobile && document.hidden) ||
      this.running ||
      this.retryAfter > Date.now()
    )
      return;
    void this.sync();
  }
  private changed(path: string, force = false) {
    this.disk.invalidate(force ? undefined : path);
    if (!this.ready || !this.prefs.library || !this.alive || (!force && !this.disk.accepts(path))) return;
    this.generation++;
    this.dirtyAt ||= Date.now();
    this.prefs.dirty = true;
    void this.persist().catch(() => {});
    if (!this.running) this.status("已存本机，待检查");
    if (this.prefs.auto)
      this.schedule(
        Math.max(50, Math.min(Platform.isMobile ? 2000 : 5000, 20000 - (Date.now() - this.dirtyAt))),
      );
  }
  private schedule(ms: number) {
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.wake(), ms);
  }
  manual() {
    if (!this.client || !this.prefs.library) {
      new Notice("请在 Drive Vault Sync 设置中登录并选择云端库");
      return;
    }
    void this.sync(true);
  }
  async sync(manual = false, background = false) {
    if (this.disabled || !this.alive || !this.ready || !this.client || !this.prefs.library) return;
    if (this.running) {
      this.requestAgain ||= manual;
      return;
    }
    if (!manual && !background && (!this.prefs.auto || (Platform.isMobile && document.hidden))) return;
    this.running = true;
    let release!: () => void;
    this.activeSync = new Promise<void>((done) => {
      release = done;
    });
    window.clearTimeout(this.timer);
    const epoch = this.generation;
    this.dirtyAt = 0;
    try {
      this.status("同步中…");
      ensure(this.client.identity?.account === this.prefs.account, "wrong_account");
      if (manual) this.disk.invalidate();
      const report = await new Engine(
        this.disk,
        this.client.remote(this.prefs.library, this.prefs.attachments),
        this.prefs.state,
        () => this.persist(),
      ).sync();
      this.failures = 0;
      this.retryAfter = 0;
      const changed = epoch !== this.generation;
      this.prefs.dirty = changed || Object.keys(this.prefs.state.pending).length > 0;
      this.prefs.last = Date.now();
      await this.persist();
      this.center?.synced();
      const issues = report.problems.length;
      if (issues) this.status("有 " + issues + " 项需检查");
      else if (this.prefs.state.conflicts.length)
        this.status(this.prefs.state.conflicts.length + " 项冲突待处理");
      else if (changed) this.status("已处理更改，等待复查");
      else if (report.sent) this.status("已上传到 Drive · " + report.sent + " 个文件");
      else if (report.received) this.status("已下载 " + report.received + " 个文件");
      else this.status("已检查 · " + new Date().toLocaleTimeString());
      if (report.merged) new Notice("已自动合并 " + report.merged + " 篇笔记，两份原稿可恢复 30 天");
      if (report.conflicts) new Notice("发现不同版本，请打开「冲突管理中心」对比。");
      if (
        changed ||
        report.problems.some((x) =>
          ["local_busy", "conflict", "local_changed", "file_changed"].includes(x.code),
        )
      )
        this.schedule(4000);
    } catch (e) {
      this.status(describe(e));
      const retry = e instanceof SyncError && (e.status >= 500 || e.status === 429);
      const delay = retry
        ? Math.min(5 * minute, 3000 * 2 ** Math.min(this.failures++, 7)) + Math.floor(Math.random() * 1400)
        : minute;
      this.retryAfter = Date.now() + delay;
      if (retry) this.schedule(delay + 50);
    } finally {
      this.running = false;
      this.activeSync = undefined;
      release();
      if (manual) new Notice("Drive · " + this.message);
      this.tab.redraw();
      if (this.requestAgain) {
        this.requestAgain = false;
        this.manual();
      }
    }
  }
  async login() {
    ensure(!this.running, "busy");
    const origin = checkOrigin(this.prefs.origin);
    ensure(!this.lab || origin === __ORIGIN__, "unsafe_endpoint");
    this.prefs.origin = origin;
    await this.persist();
    const flow = await new Client(origin).begin(
      this.prefs.deviceName?.trim() ||
        (Platform.isIosApp ? "iPhone / iPad" : Platform.isMacOS ? "Mac" : "Obsidian"),
      this.app.vault.getName(),
      !!this.client,
    );
    this.storage.setSecret(loginID, JSON.stringify(flow));
    this.status("在浏览器中完成 Google 登录");
    window.open(origin + "/oauth/start?tx=" + flow.tx, "_blank", "noopener");
  }
  async complete(tx: string, ticket: string) {
    if (this.applyingLogin) return;
    this.applyingLogin = true;
    try {
      const flow = this.readSecret<PendingLogin>(loginID);
      ensure(
        flow && flow.tx === tx && flow.origin === this.prefs.origin && flow.until >= Date.now(),
        "login_expired",
      );
      const identity = await new Client(flow.origin).exchange(tx, ticket, flow.verifier);
      ensure(!this.prefs.account || this.prefs.account === identity.account, "wrong_account");
      this.storage.setSecret(loginID, "");
      const old = this.client;
      this.storage.setSecret(secretID, JSON.stringify({ ...identity, origin: flow.origin }));
      this.prefs.account = identity.account;
      this.client = new Client(flow.origin, identity);
      this.devices = [];
      this.grant = undefined;
      this.failures = 0;
      this.retryAfter = 0;
      await this.persist();
      if (old?.identity) void old.api({ kind: "revoke", device: old.identity.device }).catch(() => {});
      new Notice("Google 已连接");
      if (this.prefs.library) this.manual();
      else await this.refresh(true);
    } finally {
      this.applyingLogin = false;
      this.tab.redraw();
    }
  }
  async refresh(prompt = false) {
    ensure(this.client, "login_required");
    const { libraries } = await this.client.api<{ libraries: Library[] }>({ kind: "libraries" });
    this.choices = this.lab ? libraries.filter((x) => x.name === testName) : libraries;
    this.status("请选择云端笔记库");
    this.tab.redraw();
    if (prompt && this.lab) {
      ensure(this.choices.length <= 1, "duplicate_path");
      const existing = this.choices[0];
      this.confirm(
        existing ? "连接测试库" : "建立测试库",
        "仅在 DriveSyncLab 内同步笔记和支持的附件。",
        "继续",
        () => this.connect(existing, testName),
      );
    }
  }
  confirm(title: string, text: string, button: string, fn: () => Promise<void>) {
    new Confirm(this.app, title, text, button, () => this.action(fn)).open();
  }
  async connect(library: Library | undefined, name: string) {
    ensure(!this.prefs.library && this.client && !this.running, "busy");
    ensure(!this.lab || (library?.name ?? name) === testName, "empty_only");
    // A new client never merges two populated libraries implicitly.
    if (library) ensure(this.disk.paths().length === 0, "empty_only");
    const choice =
      library ??
      (await this.client.api<{ library: Library }>({ kind: "createLibrary", name, opId: randomId() }))
        .library;
    if (!library && this.disk.paths().length) {
      const entries = await this.client.remote(choice).list();
      ensure(entries.length === 0, "empty_only");
    }
    ensure(!this.prefs.library, "busy");
    this.prefs.library = choice;
    await this.persist();
    this.tab.redraw();
    await this.sync(true);
  }
  async loadDevices() {
    ensure(this.client, "login_required");
    const info = await this.client.api<{
      devices: Device[];
      grant?: { renewed?: number; expiresAt?: number; needsLogin?: boolean };
    }>({ kind: "devices" });
    this.devices = info.devices;
    this.grant = info.grant;
    this.tab.redraw();
  }
  async revoke(id?: string, all = false) {
    ensure(!this.running && this.client, "busy");
    const self = this.client.identity!.device;
    try {
      await this.client.api(all ? { kind: "disconnect" } : { kind: "revoke", device: id ?? self });
    } catch (e) {
      if (all || (id && id !== self) || !(e instanceof SyncError && e.code === "device_revoked")) throw e;
    }
    if (id && id !== self && !all) {
      await this.loadDevices();
      return;
    }
    this.storage.setSecret(secretID, "");
    this.storage.setSecret(loginID, "");
    this.client = undefined;
    this.devices = [];
    this.grant = undefined;
    this.choices = [];
    this.status("本机已退出，笔记保留");
    this.tab.redraw();
  }
}
const minute = 60000;
export default VaultPlugin;

class SyncTab extends PluginSettingTab {
  private note?: HTMLElement;
  private visible = false;
  constructor(
    app: App,
    private p: VaultPlugin,
  ) {
    super(app, p);
  }
  hide() {
    this.visible = false;
    this.note = undefined;
  }
  redraw() {
    if (this.visible) this.display();
  }
  update() {
    this.note?.setText(this.p.message);
  }
  display() {
    this.visible = true;
    const p = this.p,
      el = this.containerEl;
    el.empty();
    el.addClass("dvs-panel");
    el.createEl("h3", { text: "Google Drive 同步" });
    this.note = el.createDiv({ cls: "dvs-state", text: p.message });
    if (p.lab)
      el.createEl("p", {
        cls: "dvs-muted",
        text: "仅限 DriveSyncLab 测试库。普通删除不会同步，处理冲突后可恢复原稿 30 天。",
      });
    new Setting(el)
      .setName("同步附件")
      .setDesc("图片、PDF、文档和音视频等，每个最大 24 MiB。关闭后保留两端已有文件。")
      .addToggle((t) =>
        t
          .setValue(!!p.prefs.attachments)
          .setDisabled(p.running)
          .onChange(async (value) => {
            p.prefs.attachments = value;
            p.disk.invalidate();
            await p.persist();
            if (p.client && p.prefs.library && p.prefs.auto) p.manual();
          }),
      );
    if (!p.client) {
      new Setting(el)
        .setName("设备名称")
        .setDesc("可选，便于区分不同的 Mac。")
        .addText((t) =>
          t
            .setValue(p.prefs.deviceName ?? "")
            .setPlaceholder(Platform.isMobile ? "iPhone" : "Mac")
            .onChange((v) => {
              p.prefs.deviceName = v.slice(0, 48);
            }),
        );
      if (!p.lab && !p.prefs.account)
        new Setting(el)
          .setName("同步服务")
          .setDesc("只连接你信任的自托管 Worker。")
          .addText((t) =>
            t
              .setPlaceholder("https://…")
              .setValue(p.prefs.origin)
              .onChange((v) => {
                p.prefs.origin = v.trim();
              }),
          );
      new Setting(el)
        .setName("连接 Google Drive")
        .setDesc("在系统浏览器中登录，再点「返回 Obsidian」。")
        .addButton((b) =>
          b
            .setCta()
            .setButtonText("使用 Google 登录")
            .onClick(() => p.action(() => p.login())),
        );
    } else {
      new Setting(el)
        .setName(p.client.identity!.email)
        .setDesc("Google 账号")
        .addButton((b) => b.setButtonText("重新登录").onClick(() => p.action(() => p.login())));
      if (!p.prefs.library) {
        new Setting(el)
          .setName("选择云端笔记库")
          .addButton((b) => b.setButtonText("刷新").onClick(() => p.action(() => p.refresh())));
        for (const lib of p.choices)
          new Setting(el)
            .setName(lib.name)
            .setDesc("只允许连接到本机空库。")
            .addButton((b) =>
              b
                .setCta()
                .setButtonText("连接")
                .onClick(() =>
                  p.confirm("连接云端库", "下载到当前空库，随后启用双向同步。", "连接", () =>
                    p.connect(lib, ""),
                  ),
                ),
            );
        if (!p.lab || !p.choices.length) {
          let name = p.lab ? testName : this.app.vault.getName();
          const create = new Setting(el).setName("新建云端库");
          if (!p.lab)
            create.addText((t) =>
              t.setValue(name).onChange((v) => {
                name = v.trim();
              }),
            );
          create.addButton((b) =>
            b
              .setCta()
              .setButtonText("创建")
              .onClick(() =>
                p.confirm(
                  "新建云端库",
                  name + " · 将上传当前库中 " + p.disk.paths().length + " 个文件。",
                  "创建并同步",
                  () => p.connect(undefined, name),
                ),
              ),
          );
        }
      } else {
        new Setting(el)
          .setName(p.prefs.library.name)
          .setDesc(p.summary())
          .addButton((b) =>
            b
              .setCta()
              .setDisabled(p.running)
              .setButtonText("立即同步")
              .onClick(() => p.manual()),
          );
        new Setting(el)
          .setName("自动同步")
          .setDesc("编辑后上传，回到前台时检查，每分钟检查一次。")
          .addToggle((t) =>
            t.setValue(p.prefs.auto).onChange(async (value) => {
              p.prefs.auto = value;
              await p.persist();
              if (value) p.manual();
            }),
          );
        p.details(el);
      }
      new Setting(el)
        .setName("已登录设备")
        .addButton((b) => b.setButtonText("查看设备").onClick(() => p.action(() => p.loadDevices())));
      if (p.grant?.renewed)
        el.createDiv({
          cls: "dvs-muted",
          text:
            "Google 授权已更新 · " +
            new Date(p.grant.renewed).toLocaleString() +
            (p.grant.expiresAt ? " · 到期 " + new Date(p.grant.expiresAt).toLocaleDateString() : ""),
        });
      if (p.grant?.needsLogin)
        el.createDiv({ cls: "dvs-warning", text: "请在一台设备上重新登录，以更新 Google 授权。" });
      if (p.devices.length) {
        let label = p.devices.find((x) => x.current)?.name ?? "";
        new Setting(el)
          .setName("本机名称")
          .setDesc("给两台 Mac 取不同名字，方便识别和单独撤销。")
          .addText((t) =>
            t.setValue(label).onChange((v) => {
              label = v.trim();
            }),
          )
          .addButton((b) =>
            b.setButtonText("保存").onClick(() =>
              p.action(async () => {
                ensure(label.length > 0 && label.length <= 48, "bad_device_name");
                await p.client!.api({ kind: "renameDevice", name: label });
                p.prefs.deviceName = label;
                await p.persist();
                await p.loadDevices();
              }),
            ),
          );
      }
      for (const d of p.devices)
        new Setting(el)
          .setName(d.name + (d.current ? " · 本机" : ""))
          .setDesc("设备 " + d.id.slice(0, 6) + " · 闲置 90 天后需重新登录")
          .addButton((b) =>
            b
              .setButtonText("撤销")
              .onClick(() =>
                p.confirm("撤销这台设备", "下次同步时这台设备需要重新登录。", "撤销", () => p.revoke(d.id)),
              ),
          );
      new Setting(el)
        .setName("退出本机")
        .addButton((b) =>
          b
            .setButtonText("退出")
            .onClick(() => p.confirm("退出本机", "本地笔记和待传记录保留。", "退出", () => p.revoke())),
        );
      new Setting(el)
        .setName("断开 Google")
        .setDesc("撤销所有设备和 Google 授权，保留文件。")
        .addButton((b) =>
          b
            .setWarning()
            .setButtonText("断开")
            .onClick(() =>
              p.confirm("断开所有设备", "所有设备需要重新授权。已保存的笔记不会被删除。", "全部断开", () =>
                p.revoke(undefined, true),
              ),
            ),
        );
    }
    el.createEl("p", {
      cls: "dvs-muted",
      text: "Markdown 每篇最大 1 MiB。隐藏目录和 _Local 不同步。笔记与附件经 Worker 传输，保存在 Google Drive，未使用端到端加密。",
    });
    el.createEl("small", { text: "Drive Vault Sync " + __VERSION__ });
  }
}
