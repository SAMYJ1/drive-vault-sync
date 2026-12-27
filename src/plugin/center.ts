import { App, Modal, Notice, setIcon, TFile } from "obsidian";
import { diffArrays } from "diff";
import type VaultPlugin from "./main";
import { compatible, isNote, mime, sizeOf } from "../shared/content";
import { ensure, hash, randomId, type Entry } from "../shared/protocol";
import type { Choice, ConflictPair, Snapshot, Resolution } from "../shared/conflicts";
import { describe } from "./messages";

function button(el: HTMLElement, text: string, callback: () => void, cls = "") {
  const b = el.createEl("button", { text, cls, attr: { type: "button" } });
  b.addEventListener("click", callback);
  return b;
}
function icon(el: HTMLElement, id: string) {
  const box = el.createSpan({ cls: "dvs-icon", attr: { "aria-hidden": "true" } });
  setIcon(box, id);
}
const shortName = (path: string) => path.split("/").pop()!;
const date = (stamp: number) => new Date(stamp).toLocaleString();
function fileRow(
  el: HTMLElement,
  name: string,
  detail: string,
  active: boolean,
  action: string,
  open: () => void,
) {
  const row = el.createDiv({ cls: "dvs-file" });
  icon(row, active ? "files" : "history");
  const label = row.createDiv({ cls: "dvs-file-info" });
  label.createEl("strong", { text: shortName(name) });
  label.createDiv({ cls: "dvs-sub", text: detail });
  const b = button(row, action, open);
  b.setAttribute("aria-label", action + " · " + name);
  return b;
}
const labels: Record<Choice, string> = {
  main: "保留主文件",
  variant: "采用副本",
  both: "两份都保留",
  merge: "手动合并",
  auto: "自动合并",
};
function textPanes(left: HTMLElement, right: HTMLElement, a: string, b: string) {
  const old = a.split("\n"),
    next = b.split("\n");
  const diffs =
    old.length + next.length <= 12000 ? diffArrays(old, next, { timeout: 80, maxEditLength: 1800 }) : null;
  const l = left.createEl("pre", { cls: "dvs-diff", attr: { "aria-label": "主文件内容", tabindex: "0" } });
  const r = right.createEl("pre", { cls: "dvs-diff", attr: { "aria-label": "副本内容", tabindex: "0" } });
  if (!diffs) {
    l.setText(a);
    r.setText(b);
    return;
  }
  for (const part of diffs) {
    const text = part.value.join("\n") + "\n";
    if (!part.added) l.createSpan({ text, cls: part.removed ? "dvs-old" : "" });
    if (!part.removed) r.createSpan({ text, cls: part.added ? "dvs-new" : "" });
  }
}
export class Center extends Modal {
  private token = 0;
  private busy = false;
  private list: ConflictPair[] = [];
  private history: Snapshot[] = [];
  private next?: string;
  private query = "";
  private openTab: "cases" | "history" = "cases";
  private previews: string[] = [];
  private comparing?: ConflictPair;
  private lastMergeAt?: number;
  private stale = false;
  constructor(
    app: App,
    private host: VaultPlugin,
    private closed: () => void,
  ) {
    super(app);
  }
  onOpen() {
    this.modalEl.addClass("dvs-center");
    this.contentEl.addClass("dvs-content");
    this.list = this.host.prefs.state.pairs ?? [];
    this.renderList();
  }
  // Never replace an open comparison or a manual draft on a background sync.
  synced() {
    if (this.busy) return;
    const state = this.host.prefs.state;
    const latest = state.pairs ?? [];
    const changed =
      JSON.stringify(latest) !== JSON.stringify(this.list) || this.lastMergeAt !== state.lastMerge?.at;
    this.list = latest;
    const item = this.comparing;
    if (item) {
      const current = latest.find((c) => c.variant.id === item.variant.id);
      const same = (a: Entry, b: Entry) => a.id === b.id && a.path === b.path && a.hash === b.hash;
      if (
        !this.stale &&
        (!current || !same(item.main, current.main) || !same(item.variant, current.variant))
      ) {
        this.stale = true;
        const info = current ? "文件已有新内容，请返回列表重新对比。" : "其他设备已处理这项冲突。";
        const warning = this.contentEl.createDiv({
          cls: "dvs-error",
          attr: { role: "alert" },
          text: info + " 此页面已停止提交，离开前可复制草稿。",
        });
        this.contentEl.insertBefore(warning, this.contentEl.querySelector(".dvs-actions"));
        this.contentEl
          .querySelectorAll<HTMLButtonElement>(".dvs-choices button, .dvs-actions .mod-cta")
          .forEach((b) => (b.disabled = true));
      }
    } else if (changed && this.openTab === "cases") {
      const offset = this.contentEl.scrollTop;
      this.renderList();
      this.contentEl.scrollTop = offset;
    } else if (changed) {
      this.contentEl.querySelector(".dvs-tabs button")?.setText("待处理 · " + this.list.length);
    }
  }
  private reset() {
    for (const u of this.previews) URL.revokeObjectURL(u);
    this.previews = [];
    this.token++;
    this.contentEl.empty();
    this.contentEl.scrollTop = 0;
    return this.token;
  }
  onClose() {
    this.reset();
    this.closed();
  }
  private problem(e: unknown) {
    const msg = describe(e);
    this.contentEl.querySelector(".dvs-error")?.remove();
    const error = this.contentEl.createDiv({ cls: "dvs-error", attr: { role: "alert" } });
    error.createSpan({ text: msg });
    button(error, "刷新列表", () => void this.reload());
    new Notice(msg);
  }
  private screen(title: string) {
    this.reset();
    this.titleEl.setText(title);
    return this.contentEl;
  }
  private async reload() {
    if (this.busy) return;
    const token = this.token;
    this.busy = true;
    try {
      if (this.openTab === "history") {
        await this.loadHistory(false);
      } else {
        await this.host.refreshIssues();
        if (token !== this.token) return;
        this.list = this.host.prefs.state.pairs ?? [];
        this.renderList();
      }
    } catch (e) {
      if (token === this.token) this.problem(e);
    } finally {
      this.busy = false;
    }
  }
  private renderList(loading = false) {
    this.comparing = undefined;
    this.stale = false;
    this.list = this.host.prefs.state.pairs ?? [];
    this.lastMergeAt = this.host.prefs.state.lastMerge?.at;
    const el = this.screen("冲突管理中心");
    const tabs = el.createDiv({ cls: "dvs-tabs" });
    const cases = button(tabs, "待处理 · " + this.list.length, () => {
      if (this.busy) return;
      this.openTab = "cases";
      this.list = this.host.prefs.state.pairs ?? [];
      this.renderList();
    });
    const past = button(tabs, "历史版本 · 30 天", () => {
      if (this.busy) return;
      this.openTab = "history";
      this.searchHistory("");
    });
    cases.setAttribute("aria-pressed", String(this.openTab === "cases"));
    past.setAttribute("aria-pressed", String(this.openTab === "history"));
    button(tabs, "刷新", () => void this.reload(), "dvs-refresh");
    if (this.openTab === "cases") {
      if (this.list.length === 0) {
        const empty = el.createDiv({ cls: "dvs-empty" });
        icon(empty, "check-circle-2");
        empty.createEl("strong", { text: "没有待处理的冲突" });
        empty.createDiv({ cls: "dvs-sub", text: "已处理的文件可在历史版本中找回。" });
      } else {
        el.createEl("p", { cls: "dvs-sub", text: "处理结果会同步到其他设备。原来的两份内容仍可恢复。" });
        for (const item of this.list) {
          const folder = item.main.path.includes("/")
            ? item.main.path.split("/").slice(0, -1).join("/")
            : "根目录";
          const type = isNote(item.main.path)
            ? "笔记"
            : mime(item.main.path)?.startsWith("image/")
              ? "图片"
              : "附件";
          fileRow(
            el,
            item.main.path,
            [type, folder, item.legacy ? "旧版副本" : item.device].filter(Boolean).join(" · "),
            true,
            "对比",
            () => {
              if (!this.busy) void this.compare(item);
            },
          );
        }
      }
      const merged = this.host.prefs.state.lastMerge;
      if (merged)
        el.createDiv({ cls: "dvs-sub", text: "最近自动合并 · " + merged.path + " · " + date(merged.at) });
      return;
    }
    const search = el.createDiv({ cls: "dvs-search" });
    const input = search.createEl("input", {
      attr: {
        type: "search",
        "aria-label": "搜索历史版本",
        placeholder: "按文件名或路径查找",
        maxlength: "900",
      },
    });
    input.value = this.query;
    input.disabled = loading;
    input.addEventListener("keydown", (e) => {
      if (!e.isComposing && e.key === "Enter") {
        e.preventDefault();
        this.searchHistory(input.value);
      }
    });
    button(search, "查找", () => this.searchHistory(input.value)).disabled = loading;
    if (this.query) button(search, "清除", () => this.searchHistory("")).disabled = loading;
    el.createEl("p", {
      cls: "dvs-sub",
      text: "点「恢复」可先预览笔记和图片。确认后另存为新文件，不覆盖当前内容。",
    });
    if (!this.history.length)
      el.createDiv({
        cls: "dvs-empty",
        text: loading ? "正在读取…" : this.query ? "没有匹配的版本" : "暂无可恢复的版本",
      });
    for (const v of this.history) {
      const action =
        v.reason === "trash"
          ? "移入回收站前"
          : v.reason === "rename"
            ? "改名前"
            : v.reason === "edit"
              ? "编辑前"
              : (v.reason === "auto" ? "自动合并前" : "处理前") +
                (v.side === "variant" ? " · 副本" : " · 主文件");
      const directory = v.path.includes("/") ? v.path.slice(0, v.path.lastIndexOf("/") + 1) : "";
      fileRow(
        el,
        v.path,
        [
          directory,
          action,
          date(v.createdAt),
          "剩余 " + Math.max(1, Math.ceil((v.expiresAt - Date.now()) / 86400000)) + " 天",
        ]
          .filter(Boolean)
          .join(" · "),
        false,
        "恢复",
        () => this.confirmRestore(v),
      );
    }
    if (this.next)
      button(el, "加载更多", () => {
        if (!this.busy) void this.loadMore();
      });
  }
  private searchHistory(value: string) {
    if (this.busy) return;
    this.history = [];
    this.query = value.trim();
    this.next = undefined;
    this.renderList(true);
    void this.reload();
  }
  private async loadMore() {
    this.busy = true;
    try {
      await this.loadHistory(true);
    } catch (e) {
      this.problem(e);
    } finally {
      this.busy = false;
    }
  }
  private async loadHistory(more: boolean) {
    const token = this.token;
    const offset = this.contentEl.scrollTop;
    const result = await this.host.remote().history(more ? this.next : undefined, this.query);
    if (token !== this.token) return;
    this.history = more ? [...this.history, ...result.versions] : result.versions;
    this.next = result.next;
    this.busy = false;
    this.renderList();
    if (more) this.contentEl.scrollTop = offset;
  }
  private confirmRestore(snapshot: Snapshot) {
    if (this.busy) return;
    const el = this.screen("恢复为新文件");
    el.createEl("h3", { text: snapshot.path });
    el.createDiv({
      cls: "dvs-sub",
      text: date(snapshot.createdAt) + " · 到期 " + date(snapshot.expiresAt),
    });
    el.createEl("p", { text: "将在原目录保存带「恢复」标记的新副本，保留当前文件。" });
    if (isNote(snapshot.path) || mime(snapshot.path)?.startsWith("image/")) {
      const preview = el.createDiv({ cls: "dvs-preview", attr: { "aria-live": "polite" } });
      void this.preview(snapshot, preview);
    } else {
      el.createDiv({ cls: "dvs-sub", text: "SHA-256 · " + snapshot.hash.slice(0, 12) });
    }
    const footer = el.createDiv({ cls: "dvs-actions" });
    button(footer, "取消", () => {
      if (!this.busy) this.renderList();
    });
    const opId = randomId();
    const accept = button(
      footer,
      "确认恢复",
      () =>
        void this.submit(accept, async () => {
          const file = await this.host.restore(snapshot, opId);
          return "恢复副本已创建 · " + file.path;
        }),
      "mod-cta",
    );
  }
  private async preview(snapshot: Snapshot, box: HTMLElement) {
    const token = this.token;
    box.setText("正在读取旧版本…");
    try {
      ensure(this.host.disk.accepts(snapshot.path), "attachment_disabled");
      const data = await this.host.remote().preview(snapshot.id);
      ensure(
        compatible(snapshot.path, data) && (await hash(data)) === snapshot.hash,
        "archive_mismatch",
        409,
      );
      if (token !== this.token) return;
      box.empty();
      if (typeof data === "string") {
        box.createEl("pre", {
          cls: "dvs-diff",
          text: data || "（空白笔记）",
          attr: { tabindex: "0", "aria-label": "旧版内容" },
        });
      } else {
        this.drawImage(box, snapshot, data, true);
      }
    } catch (e) {
      if (token !== this.token) return;
      box.setText("无法预览 · " + describe(e));
    }
  }
  private async submit(accept: HTMLButtonElement, fn: () => Promise<string>) {
    if (this.busy) return;
    this.busy = true;
    const token = this.token;
    this.contentEl.querySelector(".dvs-error")?.remove();
    const controls = Array.from(this.contentEl.querySelectorAll("button,textarea")) as (
      | HTMLButtonElement
      | HTMLTextAreaElement
    )[];
    controls.forEach((c) => (c.disabled = true));
    const label = accept.textContent!;
    accept.setText(this.host.running ? "同步后保存…" : "正在保存…");
    try {
      const result = await fn();
      new Notice(result, 7000);
      if (this.token === token) {
        this.list = this.host.prefs.state.pairs ?? [];
        this.renderList();
      }
    } catch (e) {
      if (this.token === token) {
        controls.forEach((c) => (c.disabled = false));
        accept.setText(label);
        this.busy = false;
        this.synced();
        if (!this.stale && this.token === token) this.problem(e);
      } else new Notice(describe(e));
    } finally {
      this.busy = false;
    }
  }
  private async content(entry: Entry) {
    const data = await this.host.disk.read(entry.path);
    ensure((await hash(data)) === entry.hash, "conflict_changed", 409);
    return data;
  }
  private drawImage(
    target: HTMLElement,
    entry: Pick<Entry, "path">,
    content: ArrayBuffer,
    archived = false,
  ) {
    const img = target.createEl("img", { cls: "dvs-photo", attr: { alt: entry.path } });
    const caption = target.createDiv({ cls: "dvs-sub", text: sizeOf(content).toLocaleString() + " 字节" });
    const token = this.token;
    let fallback = false;
    img.addEventListener("error", () => {
      if (token !== this.token) return;
      if (!archived && !fallback) {
        fallback = true;
        const file = this.app.vault.getAbstractFileByPath(entry.path);
        if (file instanceof TFile) {
          img.src = this.app.vault.getResourcePath(file);
          return;
        }
      }
      img.hidden = true;
      zoom.disabled = true;
      caption.setText("设备无法预览此格式 · " + sizeOf(content).toLocaleString() + " 字节");
    });
    img.addEventListener("load", () =>
      caption.setText(
        img.naturalWidth + " × " + img.naturalHeight + " · " + sizeOf(content).toLocaleString() + " 字节",
      ),
    );
    const zoom = button(target, "放大查看", () => {
      const view = new Modal(this.app);
      view.titleEl.setText(entry.path);
      view.contentEl.createEl("img", { cls: "dvs-full", attr: { src: img.src, alt: entry.path } });
      view.open();
    });
    const uri = URL.createObjectURL(new Blob([content], { type: mime(entry.path) }));
    this.previews.push(uri);
    img.src = uri;
  }
  private async compare(item: ConflictPair) {
    const el = this.screen("比较版本");
    const token = this.token;
    button(el, "‹ 返回列表", () => this.renderList(), "dvs-back");
    el.createEl("h3", { text: item.main.path });
    const hint = el.createEl("p", { cls: "dvs-sub", text: "正在核对两份内容…" });
    try {
      const [main, variant] = await Promise.all([this.content(item.main), this.content(item.variant)]);
      if (token !== this.token) return;
      const isText = typeof main === "string" && typeof variant === "string";
      const isImage =
        mime(item.main.path)?.startsWith("image/") && mime(item.variant.path)?.startsWith("image/");
      hint.setText(
        (item.legacy ? "旧版命名匹配，请先确认两份文件的关系。" : "") + "原有链接继续使用主文件路径。",
      );
      const grid = el.createDiv({ cls: "dvs-compare" + (isImage ? " dvs-images" : "") });
      const panes = [item.main, item.variant].map((e, i) => {
        const box = grid.createDiv({ cls: "dvs-side" });
        box.createEl("strong", {
          text: i ? "冲突副本" + (item.device ? " · " + item.device : "") : "主文件",
        });
        box.createDiv({ cls: "dvs-name", text: shortName(e.path), attr: { title: e.path } });
        return box;
      });
      if (isText) textPanes(panes[0], panes[1], main, variant);
      else if (isImage && typeof main !== "string" && typeof variant !== "string") {
        this.drawImage(panes[0], item.main, main);
        this.drawImage(panes[1], item.variant, variant);
      } else {
        for (const [i, entry] of [item.main, item.variant].entries()) {
          panes[i].createDiv({ cls: "dvs-sub", text: "SHA-256 · " + entry.hash.slice(0, 12) });
          button(panes[i], "打开文件", () => {
            const file = this.app.vault.getAbstractFileByPath(entry.path);
            if (file instanceof TFile) {
              this.close();
              void this.app.workspace.getLeaf(false).openFile(file);
            }
          });
        }
      }
      const selector = el.createDiv({ cls: "dvs-choices" });
      const choices: Choice[] = isText ? ["main", "variant", "merge", "both"] : ["main", "variant", "both"];
      let selected: Choice | undefined;
      const editor = el.createDiv({ cls: "dvs-editor" });
      const input = editor.createEl("textarea", {
        attr: { "aria-label": "合并结果", spellcheck: "false" },
      });
      if (isText) {
        input.value = main;
        editor.createDiv({ cls: "dvs-sub", text: "合并稿仅保存在当前窗口，离开前请确认保存或复制。" });
        const tools = editor.createDiv({ cls: "dvs-tools" });
        button(tools, "插入副本内容", () => {
          input.setRangeText(variant, input.selectionStart, input.selectionEnd, "end");
          input.focus();
        });
        button(tools, "从头使用主文件", () => {
          input.value = main;
        });
      }
      editor.hidden = true;
      const result = el.createDiv({
        cls: "dvs-outcome",
        text: "选择处理方式，确认前不会修改任何文件。",
        attr: { "aria-live": "polite" },
      });
      const footer = el.createDiv({ cls: "dvs-actions" });
      button(footer, "稍后处理", () => this.renderList());
      const accept = button(
        footer,
        "确认处理",
        () => {
          if (!selected || this.stale) return;
          const resolution: Resolution = {
            main: item.main,
            variant: item.variant,
            choice: selected,
            opId: randomId(),
            ...(selected === "merge" ? { text: input.value } : {}),
          };
          void this.submit(accept, async () => {
            await this.host.resolveIssue(resolution);
            return "冲突已处理，历史版本可恢复 30 天";
          });
        },
        "mod-cta",
      );
      accept.disabled = true;
      const buttons = choices.map((choice) =>
        button(selector, labels[choice], () => {
          selected = choice;
          accept.disabled = false;
          buttons.forEach((b, i) => b.setAttribute("aria-pressed", String(choices[i] === choice)));
          editor.hidden = choice !== "merge";
          panes.forEach((p, i) =>
            p.toggleClass(
              "dvs-selected",
              choice === "both" || (i === 0 ? choice === "main" : choice === "variant"),
            ),
          );
          result.setText(
            {
              main: "保留主文件，收起冲突副本。",
              variant: "用副本内容更新主文件，保留原有文件名。",
              both: "保留两份独立文件，所有设备不再提示此冲突。",
              merge: "编辑合并结果，确认后写入主文件。",
              auto: "",
            }[choice] + " 两份原稿都保留 30 天。",
          );
          accept.setText(choice === "both" ? "确认保留两份" : "确认" + labels[choice]);
        }),
      );
      this.comparing = item;
      this.synced();
    } catch (e) {
      if (token === this.token) this.problem(e);
    }
  }
}
