import fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { ClassicLevel } from "classic-level";
import { fixture } from "../fixture.ts";
const work = import.meta.dirname;
const app = "/Applications/Obsidian.app/Contents/MacOS/Obsidian";
if (process.platform !== "darwin" || !fs.existsSync(app))
  throw new Error("This check requires Obsidian installed on macOS");
const updateDir = join(process.env.HOME, "Library/Application Support/obsidian");
const updated = fs.existsSync(updateDir)
  ? fs
      .readdirSync(updateDir)
      .filter((n) => /^obsidian-\d+\.\d+\.\d+\.asar$/.test(n))
      .sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
      .at(-1)
  : undefined;
const run = fs.mkdtempSync(join(tmpdir(), "drive-vault-lab-"));
const random = () => randomBytes(16).toString("hex");
const key = random();
const put = (p, s) => fs.writeFileSync(p, typeof s === "string" ? s : JSON.stringify(s));
const server = createServer(async (req, res) => {
  try {
    if (req.url === "/fixture/" + key) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(await lab.handoff()));
      return;
    }
    const parts = [];
    for await (const part of req) parts.push(part);
    const r = await lab.dispatch(
      req.url,
      req.headers["x-dvs-file"]
        ? new Uint8Array(Buffer.concat(parts)).buffer
        : JSON.parse(Buffer.concat(parts).toString()),
      req.headers.authorization?.slice(7),
      undefined,
      req.headers["x-dvs-file"],
    );
    res.writeHead(r.status, { "content-type": r.headers.get("content-type") });
    res.end(Buffer.from(await r.arrayBuffer()));
  } catch (e) {
    console.error(String(e).slice(0, 160));
    res.writeHead(500);
    res.end("{}");
  }
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = "http://127.0.0.1:" + server.address().port;
const lab = await fixture(undefined, origin);
const procs = [];
const vault = (s) => join(run, s, "DriveSyncLab");
const flag = (s, x) => put(join(vault(s), ".obsidian", "go-" + x), "go");
const both = (x) => ["A", "B"].forEach((s) => flag(s, x));
const poll = async (s, stage, timeout = 24000) => {
  const file = join(vault(s), ".obsidian/lab.report.json");
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (fs.existsSync(file)) {
      const raw = fs.readFileSync(file, "utf8");
      if (raw) {
        const report = JSON.parse(raw);
        if (report.stage === "error") throw Error(s + " " + report.message + " " + report.stack);
        if (report.stage === stage) {
          console.log(s, JSON.stringify({ ...report, id: undefined }));
          return report;
        }
      }
    }
    await delay(80);
  }
  throw Error("time out " + s + " " + stage);
};
console.log("RUN", run);
try {
  for (const side of ["A", "B"]) {
    const v = vault(side),
      profile = join(run, side, "profile"),
      config = join(v, ".obsidian"),
      plugins = join(config, "plugins");
    const driver = join(plugins, "drive-test-probe");
    fs.mkdirSync(driver, { recursive: true });
    fs.mkdirSync(profile, { recursive: true });
    fs.cpSync("dist/plugin", join(plugins, "drive-vault-sync"), { recursive: true });
    const id = random().slice(0, 16);
    put(join(driver, "manifest.json"), {
      id: "drive-test-probe",
      name: "Drive Test Probe",
      version: "0.1.0",
      minAppVersion: "1.11.4",
      description: "temporary",
      author: "lab",
      isDesktopOnly: true,
    });
    put(
      join(driver, "main.js"),
      fs
        .readFileSync(join(work, "probe.cjs"), "utf8")
        .replace("__TEST_CONTEXT__", JSON.stringify({ side, origin, key, vault: v })),
    );
    put(join(config, "community-plugins.json"), ["drive-vault-sync", "drive-test-probe"]);
    put(join(profile, "obsidian.json"), {
      vaults: { [id]: { path: v, ts: Date.now(), open: true } },
      updateDisabled: true,
    });
    if (side === "B" && updated)
      fs.copyFileSync(join(updateDir, updated), join(profile, updated), fs.constants.COPYFILE_FICLONE);
    const prefs = new ClassicLevel(join(profile, "Local Storage", "leveldb"));
    const prefix = "_app://obsidian.md" + String.fromCharCode(0, 1);
    await prefs.put(prefix + "enable-plugin-" + id, "\u0001true");
    await prefs.put(
      prefix + "most-recently-installed-version",
      "\u0001" + (side === "A" ? "1.12.7" : "1.16.2"),
    );
    await prefs.close();
    const log = fs.openSync(join(run, side + ".log"), "w");
    procs.push(
      spawn(
        app,
        [
          "--user-data-dir=" + profile,
          "--disable-background-networking",
          "--disable-component-update",
          "--no-first-run",
        ],
        { stdio: ["ignore", log, log] },
      ),
    );
    fs.closeSync(log);
  }
  await Promise.all([poll("A", "login"), poll("B", "login")]);
  flag("A", "link");
  const a = await poll("A", "connected");
  flag("B", "link");
  const b = await poll("B", "connected");
  assert.equal(a.id, b.id);
  flag("A", "write");
  await poll("A", "uploaded", 32000);
  flag("B", "write");
  assert.match((await poll("B", "pulled")).text, /Mac A/);
  lab.fake.offline = true;
  both("offline");
  for (const side of ["A", "B"]) assert.equal((await poll(side, "offline")).dirty, true);
  lab.fake.offline = false;
  flag("A", "retry");
  await poll("A", "retried");
  flag("B", "retry");
  assert.equal((await poll("B", "retried")).conflicts.length, 1);
  both("settle");
  for (const side of ["A", "B"]) {
    const r = await poll(side, "settled");
    assert.equal(r.notes, 2);
    assert.equal(r.problems.length, 0);
    assert.equal(r.nDevices, 2);
    const state = fs.readFileSync(
      join(vault(side), ".obsidian/plugins/drive-vault-sync/data.json"),
      "utf8",
    );
    assert.doesNotMatch(state, /离线编辑|lab-refresh|verifier|lab-access|"secret"/);
  }
  for (const x of [...lab.db.values()].filter(
    (x) => x.body && !x.trashed && x.appProperties.dvsType === "note",
  )) {
    for (const side of ["A", "B"]) assert.equal(fs.readFileSync(join(vault(side), x.name), "utf8"), x.body);
  }
  console.log("DUAL-CONFLICT PASS");
  flag("A", "assets");
  const first = await poll("A", "assets");
  flag("B", "assets");
  const second = await poll("B", "assets");
  assert.deepEqual(first.data, second.data);
  assert.equal(first.data.length, 12);
  both("changeImage");
  for (const side of ["A", "B"]) await poll(side, "edited");
  // Two actual plugin instances upload different byte sequences from the same base.
  both("race");
  for (const side of ["A", "B"]) await poll(side, "race");
  for (const stage of ["reconcile", "verifyImage"]) {
    both(stage);
    for (const side of ["A", "B"]) await poll(side, stage);
  }
  const assets = () =>
    [...lab.db.values()].filter(
      (x) => x.name.endsWith(".png") && !x.trashed && x.appProperties.dvsType === "attachment",
    );
  assert.equal(assets().length, 2);
  assert.equal(new Set(assets().map((x) => x.sha256Checksum)).size, 2);
  for (const asset of assets())
    for (const side of ["A", "B"]) {
      const bytes = fs.readFileSync(join(vault(side), "媒体", asset.name));
      assert.deepEqual(bytes, Buffer.from(asset.body));
    }
  console.log("DUAL-ATTACHMENT PASS");
  const mobile = await lab.connect();
  both("review");
  for (const side of ["A", "B"]) assert.equal((await poll(side, "reviewing")).count, 2);
  const listing = await mobile.api({ kind: "list", library: a.id, includeAttachments: true, center: true });
  const issue = listing.conflicts.find((c) => c.main.path === "联调笔记.md");
  await mobile.api({
    kind: "resolve",
    library: a.id,
    resolution: {
      opId: random(),
      main: issue.main,
      variant: issue.variant,
      choice: "merge",
      text: "已处理的两端稿件",
    },
  });
  both("reviewResult");
  const [open, editing] = await Promise.all([poll("A", "reviewResult"), poll("B", "reviewResult")]);
  for (const r of [open, editing]) {
    assert.equal(r.count, 1);
    assert.equal(r.text, "已处理的两端稿件");
    assert.deepEqual(r.problems, []);
  }
  assert.equal(open.visible, "待处理 · 1");
  assert.equal(editing.preserved, "未提交的合并稿");
  assert.match(editing.warning, /已处理/);
  console.log("LIVE CENTER PASS");
  for (const side of ["A", "B"]) {
    flag(side, "confirmWhileSyncing");
    const state = await poll(side, "confirmed");
    assert.equal(state.count, 0);
    assert.equal(state.files, 2);
    assert.deepEqual(state.problems, []);
  }
  console.log("CONFIRM DURING SYNC PASS");
  await mobile.api({
    kind: "write",
    library: a.id,
    change: { path: "自动接收.md", opId: random(), content: "来自模拟手机。\n", base: null },
  });
  both("auto");
  const reads = await Promise.all([poll("A", "auto", 95000), poll("B", "auto", 95000)]);
  for (const r of reads) assert.equal(r.text, "来自模拟手机。\n");
  console.log("AUTO PASS", lab.fake.writes);
} finally {
  for (const proc of procs) if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGTERM");
  await delay(1400);
  for (const proc of procs) if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
  server.close();
  await lab.dispose();
  if (!process.env.KEEP_SYNC_LAB) fs.rmSync(run, { recursive: true, force: true });
}
