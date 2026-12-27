import { mkdir, readFile, writeFile, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { safeSegment, validID } from "../src/shared/protocol";

export function mcpSettings(input: unknown, access: string) {
  const settings = input as { library?: { name?: unknown; id?: unknown } } | null;
  const name = settings?.library?.name,
    id = settings?.library?.id;
  if (!validID(id) || !safeSegment(name))
    throw Error("未找到已连接的云端库。请先在 Obsidian 中登录并同步。");
  if (access !== "read" && access !== "read-write" && access !== "manage")
    throw Error("权限只能为 read、read-write 或 manage。");
  return { MCP_LIBRARY_ID: id, MCP_LIBRARY_NAME: name.normalize("NFC"), MCP_ACCESS: access };
}
export async function saveMcpSettings(
  path: string,
  namespace: string,
  access: string,
  directory = process.cwd(),
  selectedId?: string,
) {
  if (!/^[a-f0-9]{32}$/.test(namespace)) throw Error("请输入专用 Workers KV 命名空间 ID。");
  const fields = mcpSettings(JSON.parse(await readFile(path, "utf8")), access);
  if (selectedId !== undefined && fields.MCP_LIBRARY_ID !== selectedId)
    throw Error("所选笔记库有变化，请重新确认。");
  const local = resolve(directory, ".local");
  await mkdir(local, { recursive: true, mode: 0o700 });
  const secrets = resolve(local, "mcp-secrets.json");
  await writeFile(secrets, JSON.stringify(fields, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  try {
    await writeFile(resolve(local, "mcp-kv-id"), namespace + "\n", { flag: "wx", mode: 0o600 });
  } catch (error) {
    await unlink(secrets);
    throw error;
  }
}
async function main() {
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    const ask = async (label: string) => (await rl.question(label)).trim();
    const file = resolve(await ask("本机已同步插件的 data.json 路径 "));
    const settings = mcpSettings(JSON.parse(await readFile(file, "utf8")), "read");
    console.log("选中的笔记库为「" + settings.MCP_LIBRARY_NAME + "」。只绑定此库，请在下一步选择权限。");
    const namespace = await ask("单独用于 OAuth 的 Workers KV 命名空间 ID ");
    const access =
      (await ask("留空为只读。笔记读写输入 read-write，另允许附件、改名和移到回收站输入 manage ")) ||
      "read";
    await saveMcpSettings(file, namespace, access, process.cwd(), settings.MCP_LIBRARY_ID);
    console.log("配置已保存在 .local/，尚未部署。请按 docs/mcp.md 部署并完成客户端登录。");
  } finally {
    rl.close();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((e) => {
    console.error(
      e?.code === "EEXIST"
        ? "已有配置，未覆盖。"
        : e?.code || e instanceof SyntaxError
          ? "读取或保存本地配置失败。"
          : e.message,
    );
    process.exitCode = 1;
  });
}
