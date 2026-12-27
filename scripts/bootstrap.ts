import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { resolve, dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { approvedOrigins, callbackPath } from "../src/worker/origins";

type WebClient = { client_id?: string; client_secret?: string; redirect_uris?: string[] };
export function initialSecrets(web: WebClient, owner: string, uris: string[]) {
  if (
    !web?.client_id?.endsWith(".apps.googleusercontent.com") ||
    !web.client_secret ||
    !Array.isArray(web.redirect_uris)
  )
    throw Error("需要 Google Web 应用类型的客户端 JSON。");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(owner)) throw Error("请填写唯一的 Google 主邮箱。");
  if (!uris.length || uris.some((u) => !web.redirect_uris!.includes(u)))
    throw Error("回调必须与 Google Web 客户端的已授权 redirect_uris 精确匹配。");
  const sites = uris.map((s) => new URL(s));
  const path = sites[0].pathname;
  if (sites.some((u) => u.protocol !== "https:" || u.origin + path !== u.href || u.pathname !== path))
    throw Error("回调必须使用 HTTPS，同一部署的域名应使用相同路径。");
  const origins = [...new Set(sites.map((u) => u.origin))];
  const config = {
    APP_ORIGIN: origins[0],
    OAUTH_CALLBACK_PATH: path,
    ...(origins.length > 1 ? { ADDITIONAL_ORIGINS: origins.slice(1).join(",") } : {}),
  };
  if (!callbackPath(config) || !approvedOrigins(config).length) throw Error("请检查域名和回调路径。");
  return {
    ...config,
    ALLOWED_EMAIL: owner.toLowerCase(),
    GOOGLE_CLIENT_ID: web.client_id,
    GOOGLE_CLIENT_SECRET: web.client_secret,
    WRAP_KEY: randomBytes(32).toString("base64url"),
  };
}

async function main() {
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    const ask = async (prompt: string) => (await rl.question(prompt)).trim();
    const file = await ask("Google Web 客户端 JSON 文件路径（本机绝对路径） ");
    const account = await ask("唯一允许的 Google 主邮箱 ");
    const sites = (await ask("已登记的完整 HTTPS 回调地址（多个用逗号分隔） "))
      .split(",")
      .map((s) => s.trim());
    const data = await readFile(resolve(file), "utf8");
    let web;
    try {
      web = JSON.parse(data)?.web;
    } catch {
      throw Error("无法解析 JSON，请重新下载客户端文件。");
    }
    const settings = initialSecrets(web, account, sites);
    const target = resolve(".local/first-deploy.json");
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(target, JSON.stringify(settings, null, 2), { flag: "wx", mode: 0o600 });
    console.log("首次部署配置已保存到 .local/first-deploy.json。只在新建服务时使用一次，请安全保管。");
    console.log("插件填写的服务地址为 " + settings.APP_ORIGIN);
  } finally {
    rl.close();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((e) => {
    const message =
      e?.code === "EEXIST"
        ? "已有配置，未覆盖。升级部署请沿用原密钥。"
        : e?.code
          ? "无法读写配置文件。"
          : e.message;
    console.error(message);
    process.exitCode = 1;
  });
}
