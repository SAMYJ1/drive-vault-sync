import { defineConfig, exports as classes } from "cf/config";
export default defineConfig({
  worker: {
    name: "drive-vault-sync",
    compatibilityDate: "2026-12-17",
    entrypoint: "./src/worker/index.ts",
    workersDev: true,
    previewUrls: false,
    exports: { VaultCoordinator: classes.durableObject({ storage: "sqlite" }) },
    // Callback URLs contain authorization codes. Do not collect request logs or traces.
    observability: {
      enabled: false,
      logs: { enabled: false, invocationLogs: false },
      traces: { enabled: false },
    },
  },
});
