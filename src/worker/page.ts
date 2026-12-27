const esc = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const secure = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};
export function page(heading: string, message: string, status = 200, link?: string) {
  return new Response(
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Drive Vault Sync</title>
 <style>*{box-sizing:border-box}body{margin:0;color:#232331;background:#f6f6fa;font:16px/1.75 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif}main{margin:10vh auto;padding:32px;width:min(92%,500px);border-radius:22px;border:1px solid #e2e1ed;background:white}strong,a{color:#6044bc}h1{font-size:25px;line-height:1.35;margin:14px 0}p{white-space:pre-line;color:#525166}a{text-decoration:none}.btn{display:block;text-align:center;margin:24px 0;color:white;background:#6349c4;border-radius:12px;padding:12px}footer{font-size:13px;margin-top:24px}</style></head>
 <body><main><strong>Drive Vault Sync</strong><h1>` +
      esc(heading) +
      `</h1><p>` +
      esc(message) +
      `</p>` +
      (link ? '<a class="btn" href="' + esc(link) + '">返回 Obsidian</a>' : "") +
      `<footer><a href="/">首页</a> &nbsp; · &nbsp; <a href="/privacy">隐私说明</a> &nbsp; · &nbsp; <a href="https://github.com/SAMYJ1/drive-vault-sync">GitHub</a></footer></main></body></html>`,
    { status, headers: { ...secure, "content-type": "text/html; charset=utf-8" } },
  );
}
export function landing(privacy: boolean) {
  return privacy
    ? page(
        "隐私说明",
        "本服务仅用于个人笔记同步。登录时核对 Google 账号标识、已验证邮箱与按文件授权。Google 刷新凭证加密保存于 Cloudflare，设备仅持有本服务的可撤销凭证。\n\n普通 Markdown 由 Google Drive 保存，经过 Worker 处理，不提供端到端加密。服务端保存设备、笔记库标识和操作回执，不把笔记正文写入数据库。未接入广告、统计或 AI 服务。\n\n可在插件中退出本机、撤销设备或断开 Google 连接，也能在 Google 账号中撤回应用授权。云端笔记保留，由你自行管理。请勿在公开问题中提交凭证或个人笔记。",
      )
    : page(
        "在设备之间同步 Markdown",
        "从 Obsidian 的 Drive Vault Sync 设置中发起登录，在 iPhone 和 Mac 上连接同一个独立笔记库。\n\n这是私人部署，仅开放给授权账号。请用空白测试库体验，登录时无需输入开发者密钥。",
      );
}
export const response = (data: unknown, status = 200) => Response.json(data, { status, headers: secure });
export function redirect(url: string, cookie: string) {
  return new Response(null, { status: 302, headers: { ...secure, location: url, "Set-Cookie": cookie } });
}
