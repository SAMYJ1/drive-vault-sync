import { build } from "esbuild";
import { readFile, mkdir, writeFile, copyFile } from "node:fs/promises";
import {
  cleanBuildOutputDir,
  getWorkerBundleDir,
  writeWorkerConfig,
  writeRootConfig,
  readBuildOutput,
} from "@cloudflare/build-output-utils";
import { WorkerConfigSchema } from "@cloudflare/config";
import config from "../cloudflare.config.ts";
const root = process.cwd();
const origin = process.env.SYNC_ORIGIN || "";
if (origin && (!origin.startsWith("https://") || new URL(origin).origin !== origin))
  throw Error("SYNC_ORIGIN must be a bare HTTPS origin");
const manifest = JSON.parse(await readFile("manifest.json", "utf8"));
const shared = {
  bundle: true,
  target: "es2022",
  platform: "browser",
  legalComments: "inline",
  define: { __VERSION__: JSON.stringify(manifest.version) },
};
await mkdir("dist/plugin", { recursive: true });
await copyFile("manifest.json", "dist/plugin/manifest.json");
await copyFile("styles.css", "dist/plugin/styles.css");
await copyFile("LICENSE", "dist/plugin/LICENSE");
await build({
  ...shared,
  format: "cjs",
  entryPoints: ["src/plugin/main.ts"],
  outfile: "dist/plugin/main.js",
  external: ["obsidian"],
  define: {
    ...shared.define,
    __ORIGIN__: JSON.stringify(origin),
    __LAB_ONLY__: JSON.stringify(process.env.LAB_ONLY === "1"),
  },
});
await cleanBuildOutputDir(root);
const bundle = getWorkerBundleDir(root);
await mkdir(bundle, { recursive: true });
await build({
  ...shared,
  format: "esm",
  entryPoints: ["src/worker/index.ts"],
  outfile: bundle + "/index.js",
  external: ["cloudflare:workers"],
});
const { entrypoint, ...options } = config.worker;
await writeWorkerConfig({
  root,
  config: WorkerConfigSchema.parse(options),
  manifest: { type: "complete", mainModule: "index.js", modules: { "index.js": { type: "esm" } } },
});
await writeRootConfig({ root, buildContext: { isPreview: false, mode: "production" } });
await readBuildOutput(root);
await copyFile(bundle + "/index.js", "dist/worker.mjs");
console.log("Built plugin and Cloudflare Worker " + manifest.version);
