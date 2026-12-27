import test from "node:test";
import assert from "node:assert/strict";
import { mcpSettings, saveMcpSettings } from "../scripts/setup-mcp";
import { mkdtemp, writeFile, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const local = {
  origin: "https://vault.example.invalid",
  library: { name: "Lab", id: "folder-id" },
  account: "private",
  secret: "non-exportable",
  state: { records: { note: { path: "private-note.md" } } },
};
test("MCP setup only exports the selected vault and the explicitly confirmed access level", () => {
  const fields = { MCP_LIBRARY_ID: "folder-id", MCP_LIBRARY_NAME: "Lab", MCP_ACCESS: "read" };
  assert.deepEqual(mcpSettings(local, "read"), fields);
  assert.deepEqual(mcpSettings(local, "read-write"), { ...fields, MCP_ACCESS: "read-write" });
  assert.deepEqual(mcpSettings(local, "manage"), { ...fields, MCP_ACCESS: "manage" });
  assert.throws(() => mcpSettings(local, "admin"));
  assert.throws(() => mcpSettings({ library: { name: ".hidden", id: "bad/name" } }, "read"));
  assert.throws(() => mcpSettings({}, "read"));
});
test("self-hosted setup stores a private binding and fails closed on invalid or pre-existing settings", async (t) => {
  const temp = await mkdtemp(join(tmpdir(), "notes-selfhost-"));
  t.after(() => rm(temp, { force: true, recursive: true }));
  const path = join(temp, "input.json");
  await writeFile(path, JSON.stringify(local));
  const ns = "e".repeat(32);
  await assert.rejects(saveMcpSettings(path, "bad", "read", temp));
  await saveMcpSettings(path, ns, "read-write", temp);
  const settings = join(temp, ".local", "mcp-secrets.json");
  const content = await readFile(settings, "utf8");
  assert.deepEqual(JSON.parse(content), mcpSettings(local, "read-write"));
  assert.equal((await readFile(join(temp, ".local", "mcp-kv-id"), "utf8")).trim(), ns);
  if (process.platform !== "win32") assert.equal((await stat(settings)).mode & 0o077, 0);
  await assert.rejects(saveMcpSettings(path, "f".repeat(32), "read", temp));
  assert.equal(await readFile(settings, "utf8"), content);
});
