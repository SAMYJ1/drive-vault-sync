import { defineConfig, exports as classes, bindings } from "cf/config";
import { existsSync, readFileSync } from "node:fs";
const namespaceFile = ".local/mcp-kv-id";
const oauthNamespace =
  process.env.DVS_MCP_KV_ID ??
  (existsSync(namespaceFile) ? readFileSync(namespaceFile, "utf8").trim() : undefined);
if (oauthNamespace !== undefined && !/^[a-f0-9]{32}$/.test(oauthNamespace))
  throw new Error("Invalid DVS_MCP_KV_ID");
export default defineConfig({
  worker: {
    name: "drive-vault-sync",
    compatibilityDate: "2026-12-17",
    compatibilityFlags: ["global_fetch_strictly_public"],
    entrypoint: "./src/worker/index.ts",
    workersDev: true,
    previewUrls: false,
    env: oauthNamespace ? { OAUTH_KV: bindings.kv({ id: oauthNamespace }) } : {},
    exports: { VaultCoordinator: classes.durableObject({ storage: "sqlite" }) },
    // Callback URLs contain authorization codes. Do not collect request logs or traces.
    observability: {
      enabled: false,
      logs: { enabled: false, invocationLogs: false },
      traces: { enabled: false },
    },
  },
});
