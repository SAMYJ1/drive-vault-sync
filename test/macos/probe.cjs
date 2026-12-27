const { Plugin, apiVersion, requestUrl } = require("obsidian");
const opts = __TEST_CONTEXT__;
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
module.exports = class MacProbe extends Plugin {
  onload() {
    if (this.app.vault.adapter.getBasePath?.() !== opts.vault) return;
    this.app.workspace.onLayoutReady(() =>
      this.run().catch((e) =>
        this.report({ stage: "error", message: String(e), stack: e.stack?.slice(0, 500) }),
      ),
    );
  }
  report(state) {
    return this.app.vault.adapter.write(
      ".obsidian/lab.report.json",
      JSON.stringify({ apiVersion, ...state }),
    );
  }
  async run() {
    const v = this.app.vault;
    const p = this.app.plugins.getPlugin("drive-vault-sync");
    if (!p) throw Error("plugin did not load");
    const wait = async (fn, limit = 90000) => {
      const start = Date.now();
      do {
        if (await fn()) return;
        await pause(120);
      } while (Date.now() - start < limit);
      throw Error("timeout: " + p.message);
    };
    const signal = (stage) => wait(() => v.adapter.exists(".obsidian/go-" + stage));
    await wait(() => p.ready, 4000);
    const data = (await requestUrl({ url: opts.origin + "/fixture/" + opts.key, method: "POST" })).json;
    p.prefs.origin = opts.origin;
    this.app.secretStorage.setSecret(
      "drive-vault-sync-pending",
      JSON.stringify({ ...data, origin: opts.origin, until: Date.now() + 250000 }),
    );
    await p.complete(data.tx, data.ticket);
    await this.report({ stage: "login", connected: !!p.client, count: p.choices.length });
    await signal("link");
    await p.refresh();
    await p.connect(p.choices[0], "DriveSyncLab");
    await this.report({ stage: "connected", id: p.prefs.library.id, version: p.manifest.version });
    const name = "联调笔记.md";
    if (opts.side === "A") {
      await signal("write");
      const start = Date.now();
      await v.create(name, "# 联调笔记\n\n来自 Mac A。\n");
      await wait(() => Object.values(p.prefs.state.records).some((x) => x.path === name) && !p.running);
      await this.report({ stage: "uploaded", ms: Date.now() - start });
    } else {
      await signal("write");
      await p.sync(true);
      const file = v.getAbstractFileByPath(name);
      if (!file) throw Error("B failed to pull: " + p.message);
      await this.report({ stage: "pulled", text: await v.read(file) });
    }
    await signal("offline");
    const file = v.getAbstractFileByPath(name);
    await v.process(file, (s) => s + opts.side + " 的离线编辑。\n");
    await p.sync(true);
    await this.report({
      stage: "offline",
      text: await v.read(file),
      status: p.message,
      dirty: p.prefs.dirty,
    });
    await signal("retry");
    await p.sync(true);
    await this.report({ stage: "retried", status: p.message, conflicts: p.prefs.state.conflicts });
    await signal("settle");
    await p.sync(true);
    await p.loadDevices();
    await this.report({
      stage: "settled",
      notes: v.getMarkdownFiles().length,
      nDevices: p.devices.length,
      problems: p.prefs.state.problems,
    });
    const image = "媒体/并行.png";
    await signal("assets");
    if (opts.side === "A") {
      await v.createFolder("媒体");
      await v.createBinary(
        image,
        new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 255, 192, 200]).buffer,
      );
    }
    async function syncNow() {
      await wait(() => !p.running);
      await p.sync(true);
    }
    await syncNow();
    const imageFile = v.getAbstractFileByPath(image);
    if (!imageFile) throw Error("Attachment not pulled: " + p.message);
    await this.report({ stage: "assets", data: [...new Uint8Array(await v.readBinary(imageFile))] });
    await signal("changeImage");
    await v.modifyBinary(imageFile, new Uint8Array([1, 2, 255, opts.side.charCodeAt(0)]).buffer);
    await this.report({ stage: "edited" });
    for (const stage of ["race", "reconcile", "verifyImage"]) {
      await signal(stage);
      await syncNow();
      await this.report({ stage, issues: p.prefs.state.problems.map((x) => x.code) });
    }
    await signal("review");
    await syncNow();
    const notePair = p.prefs.state.pairs.find((pair) => pair.main.path === name);
    const photoPair = p.prefs.state.pairs.find((pair) => pair.main.path === image);
    if (!notePair || !photoPair) throw Error("Both conflicts must be available on each client");
    const panel = p.openCenter();
    if (opts.side === "B") {
      await panel.compare(notePair);
      panel.contentEl.querySelector("textarea").value = "未提交的合并稿";
    }
    await this.report({ stage: "reviewing", count: p.prefs.state.pairs.length });
    await signal("reviewResult");
    await syncNow();
    await this.report({
      stage: "reviewResult",
      count: p.prefs.state.pairs.length,
      visible: panel.contentEl.querySelector(".dvs-tabs button")?.textContent,
      preserved: panel.contentEl.querySelector("textarea")?.value,
      warning: panel.contentEl.querySelector("[role=alert]")?.textContent,
      text: await v.read(v.getAbstractFileByPath(name)),
      problems: p.prefs.state.problems,
    });
    panel.close();
    await signal("confirmWhileSyncing");
    await wait(() => !p.running);
    const check = p.sync(true);
    if (opts.side === "A") {
      if (!p.running) throw Error("Expected sync to be in progress");
      await p.resolveIssue({
        opId: opts.key,
        main: photoPair.main,
        variant: photoPair.variant,
        choice: "main",
      });
    }
    await check;
    await this.report({
      stage: "confirmed",
      count: p.prefs.state.pairs.length,
      problems: p.prefs.state.problems,
      files: v.getFiles().length,
    });
    await signal("auto");
    const until = Date.now();
    await wait(() => v.getAbstractFileByPath("自动接收.md"));
    await this.report({
      stage: "auto",
      text: await v.read(v.getAbstractFileByPath("自动接收.md")),
      ms: Date.now() - until,
    });
  }
};
