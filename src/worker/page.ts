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
        "本服务用于个人笔记同步。登录时核对 Google 账号标识、已验证邮箱与按文件授权。Google 刷新凭证加密保存于 Cloudflare，设备仅持有本服务的可撤销凭证。\n\nMarkdown 和用户选择同步的附件由 Google Drive 保存，经过 Worker 处理，不提供端到端加密。服务端保存设备、笔记库标识和操作回执，不把笔记正文或附件内容写入数据库。旧版本在你的 Google Drive 私有恢复目录中保留 30 天，到期后从恢复列表移除并安排转入回收站。\n\n可选的 MCP 连接需单独授权。启用后，所连接的客户端可以按授予的权限读取指定库的 Markdown，或新建和修改笔记。搜索结果、正文和操作结果会返回所连接的客户端，受对方的数据处理政策约束。Cloudflare 存储连接授权及其有效期，不向 MCP 客户端提供 Google 令牌。未接入广告或统计。\n\n可在插件中退出本机、撤销设备或断开 Google 连接，也能在 Google 账号中撤回应用授权。云端笔记保留，由你自行管理。请勿在公开问题中提交凭证或个人笔记。",
      )
    : page(
        "在设备之间同步笔记与附件",
        "从 Obsidian 的 Drive Vault Sync 设置中发起登录，在 iPhone 和 Mac 上连接同一个独立笔记库。\n\n这是私人部署，仅开放给授权账号。建议从空白本地库开始，登录时无需输入开发者密钥。",
      );
}
export const response = (data: unknown, status = 200) => Response.json(data, { status, headers: secure });
export function redirect(url: string, cookie: string) {
  return new Response(null, { status: 302, headers: { ...secure, location: url, "Set-Cookie": cookie } });
}

// Safari can omit a cookie set on a redirect from a native app. Establish the
// browser binding in a first-party document, before leaving for Google.
export async function tabStart(url: string, state: string, proof: string, nonce: string, cookie: string) {
  const r = page("正在打开 Google", "请在本标签页完成登录，随后返回 Obsidian。");
  const safeURL = JSON.stringify(url).replaceAll("<", "\\u003c");
  const script =
    '<script nonce="' +
    nonce +
    '">try{sessionStorage.setItem("dvs-tab:' +
    state +
    '","' +
    proof +
    '")}catch{}location.replace(' +
    safeURL +
    ")</script>";
  const headers = new Headers(r.headers);
  headers.set(
    "Content-Security-Policy",
    secure["Content-Security-Policy"] + "; script-src 'nonce-" + nonce + "'",
  );
  headers.set("Set-Cookie", cookie);
  return new Response(
    (await r.text()).replace("</body>", () => script + "</body>"),
    { headers },
  );
}
export async function tabReturn(nonce: string) {
  const r = page("正在验证本次登录", "请保持此页面打开。若没有自动继续，请在 Obsidian 重新发起登录。");
  const headers = new Headers(r.headers);
  headers.set(
    "Content-Security-Policy",
    secure["Content-Security-Policy"].replace("form-action 'none'", "form-action 'self'") +
      "; script-src 'nonce-" +
      nonce +
      "'",
  );
  headers.set("Referrer-Policy", "strict-origin");
  const script =
    '<script nonce="' +
    nonce +
    '">' +
    `
  (() => {
    const q=new URLSearchParams(location.search)
    const state=q.get("state"),code=q.get("code"),k="dvs-tab:"+state
    history.replaceState(null,"","/oauth/callback")
    let tab
    try {
      tab=sessionStorage.getItem(k)
      sessionStorage.removeItem(k)
    } catch {}
    if(!tab||!code){
      document.querySelector("h1").textContent="请重新登录"
      document.querySelector("p").textContent="请从 Obsidian 发起登录，并在同一浏览器标签页完成授权。"
      return
    }
    const form=document.createElement("form")
    form.method="POST"
    form.action="/oauth/finish"
    for(const [name,value] of Object.entries({state,code,tab})){
      const input=document.createElement("input")
      input.type="hidden"
      input.name=name
      input.value=value
      form.append(input)
    }
    document.body.append(form)
    form.submit()
  })()
  </script>`;
  return new Response(
    (await r.text()).replace("</body>", () => script + "</body>"),
    { headers },
  );
}
