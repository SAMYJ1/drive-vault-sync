import {
  AuthorizationError,
  OAuthAuthorizationServer,
  authorizationErrorRedirect,
  type ConsentDescription,
} from "@cloudflare/workers-oauth-provider";
import { ensure, hash, randomId, safeSegment, validID, type Library } from "../shared/protocol";
import { googleLink, redeemGoogle, type Secrets } from "./google";
import { page, response } from "./page";
import type { NotesSession, Journal } from "./notes";

export interface MCPConfig extends Secrets {
  OAUTH_KV?: KVNamespace;
  MCP_LIBRARY_ID?: string;
  MCP_LIBRARY_NAME?: string;
  MCP_ACCESS?: string;
}
type Policy = { vault: Library; write: boolean; origin: string; manage?: boolean };
export const mcpPaths = new Set([
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/mcp",
  "/.well-known/oauth-authorization-server",
  "/oauth/register",
  "/oauth/authorize",
  "/oauth/token",
  "/mcp",
]);
export function policy(env: MCPConfig, origin: string): Policy | undefined {
  const id = env.MCP_LIBRARY_ID,
    name = env.MCP_LIBRARY_NAME;
  if (
    !env.OAUTH_KV ||
    !validID(id) ||
    !safeSegment(name) ||
    !["read", "read-write", "manage"].includes(env.MCP_ACCESS ?? "") ||
    origin !== env.APP_ORIGIN?.replace(/\/$/, "")
  )
    return;
  return {
    vault: { id, name },
    write: env.MCP_ACCESS !== "read",
    origin,
    ...(env.MCP_ACCESS === "manage" ? { manage: true } : {}),
  };
}
const scopes = (p: Policy) => [
  "notes:read",
  ...(p.write ? ["notes:write"] : []),
  ...(p.manage ? ["files:manage"] : []),
  "offline_access",
];
const resource = (p: Policy) => p.origin + "/mcp";
const metadata = "/.well-known/oauth-protected-resource/mcp";
export const metadataDoc = (p: Policy) => ({
  resource: resource(p),
  authorization_servers: [p.origin],
  scopes_supported: scopes(p),
  bearer_methods_supported: ["header"],
  resource_name: "Drive Vault Notes",
});
export function loginRequired(p: Policy) {
  const r = response({ error: "login_required" }, 401);
  r.headers.set(
    "WWW-Authenticate",
    'Bearer realm="Drive Vault Notes", resource_metadata="' +
      p.origin +
      metadata +
      '", scope="' +
      scopes(p).join(" ") +
      '"',
  );
  return r;
}
function target(uri: unknown) {
  if (typeof uri !== "string") return;
  if (
    /^https:\/\/chatgpt\.com\/(?:connector_platform_oauth_redirect|connector\/oauth\/[A-Za-z0-9_-]{1,128})$/.test(
      uri,
    )
  )
    return "ChatGPT";
  if (/^http:\/\/127\.0\.0\.1(?::[1-9]\d{0,4})?\/callback(?:\/[A-Za-z0-9_-]{1,128})?$/.test(uri)) {
    try {
      const u = new URL(uri);
      if (!u.port || Number(u.port) >= 1024) return "Codex";
    } catch {}
  }
}
export function provider(p: Policy) {
  return new OAuthAuthorizationServer<MCPConfig>({
    issuer: p.origin,
    authorizeEndpoint: "/oauth/authorize",
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/oauth/register",
    resources: [resource(p)],
    scopesSupported: scopes(p),
    accessTokenTTL: 900,
    refreshTokenTTL: 90 * 86400,
    refreshTokenIdleTTL: 90 * 86400,
    clientRegistrationTTL: 90 * 86400,
    clientIdMetadataDocumentEnabled: false,
    allowTokenExchangeGrant: false,
    clientRegistrationCallback: ({ clientMetadata: m }) => {
      const urls = m.redirect_uris;
      if (
        !Array.isArray(urls) ||
        !urls.length ||
        urls.length > 5 ||
        !urls.every((u) => target(u) && target(u) === target(urls[0]))
      )
        return { description: "Only Codex loopback and ChatGPT OAuth callbacks are supported." };
    },
    onError: () => {},
  });
}
const esc = (s: string) =>
  s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
// Registration is public. Keep the private vault name off the pre-login page.
function consent(details: ConsentDescription, handle: string, write: boolean, manage: boolean) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>连接笔记库 · Drive Vault Sync</title><style>
 *{box-sizing:border-box}body{margin:0;background:#f5f6fa;color:#222437;font:16px/1.65 system-ui,-apple-system,"PingFang SC",sans-serif}main{margin:7vh auto;width:min(94%,490px);background:white;border-radius:22px;padding:clamp(20px,5vw,34px);box-shadow:0 12px 45px #3232590d;overflow-wrap:anywhere}small{color:#62627a}header{color:#6352b2;font-weight:650}h1{font-size:24px;margin:14px 0}aside{background:#f5f3ff;border-radius:12px;padding:15px 18px}button{padding:13px;border:none;border-radius:10px;font:inherit;font-weight:600;color:#363649;cursor:pointer;margin-top:10px;width:100%}button[value=approve]{background:#644cc5;color:white}button:focus-visible{outline:3px solid #292348;outline-offset:3px}ul{padding-left:22px}p{margin:12px 0}code{font:inherit;font-weight:600}</style></head>
 <body><main><header>Drive Vault Sync</header><h1>允许连接笔记库吗？</h1>
 <aside><bdi>${esc(details.clientName).slice(0, 150)}</bdi> → <code>${esc(details.redirectHost)}</code><br><small>客户端名称由应用自行填写。${details.redirectIsLoopback ? "授权将交给本机应用，请仅在刚从自己的 Codex 发起连接时继续。" : "请仅在刚从自己的 ChatGPT 发起连接时继续。"}</small></aside>
 <p>范围仅限部署时指定的<strong>一个笔记库</strong>。连接后可用「笔记库状态」查看库名。</p><ul><li>搜索并读取 Markdown，按项目召回工作摘要。</li>${write ? "<li>新建、追加和替换指定段落。改写前核对版本并备份 30 天。</li>" : ""}${manage ? "<li>读取和写入附件，给笔记和附件改名或移入回收站。删除前备份 30 天。</li><li>不可清空回收站或切换笔记库。</li>" : "<li>不能删除、改名、读取附件或切换笔记库。</li>"}</ul>
 <small>被调用的笔记内容会返回给所连接的客户端。使用 Google 确认库主身份，客户端不会获得 Google 令牌。连接可续期，可随时在本库的插件设置中撤销。</small>
 <form method="post" action="/oauth/authorize"><input type="hidden" name="handle" value="${esc(handle)}"><button name="decision" value="approve">允许${manage ? "读写与文件管理" : write ? "读写" : "只读"}并用 Google 登录</button><button name="decision" value="deny">取消</button></form></main></body></html>`;
}
type Store = Journal & { del: (k: string) => void };
type Binding = { id: string; policy: string };
type Connect = { nonce: string; verifier: string; policy: string };
type Stored = { id: string; name: string; expires: number; mcp: string };
const idle = 90 * 86400000;
export class AgentLogin {
  private server;
  private api;
  private stamp;
  constructor(
    private env: MCPConfig,
    private p: Policy,
    private sub: string,
    private state: Store,
  ) {
    this.server = provider(p);
    this.api = this.server.getOAuthApi(env);
    this.stamp = hash(JSON.stringify([sub, p]));
  }
  async authorize(req: Request, redirectUri: string, form?: URLSearchParams) {
    const { api, p, state } = this;
    try {
      if (req.method === "GET") {
        const auth = await api.parseAuthRequest(req);
        ensure(
          target(auth.redirectUri) &&
            auth.codeChallenge &&
            auth.codeChallengeMethod === "S256" &&
            auth.state,
          "invalid_request",
        );
        if (!auth.scope.length) auth.scope = scopes(p);
        ensure(
          auth.scope.includes("notes:read") &&
            (!auth.scope.includes("files:manage") || auth.scope.includes("notes:write")) &&
            auth.scope.every((s) => scopes(p).includes(s)),
          "invalid_scope",
        );
        const details = await api.describeConsent(auth);
        const { handle, headers } = await api.beginConsent(auth);
        state.set("mcp-consent:" + (await hash(handle)), await this.stamp, Date.now() + 600000);
        headers.set("Content-Type", "text/html; charset=utf-8");
        headers.set("Referrer-Policy", "strict-origin");
        headers.set("X-Content-Type-Options", "nosniff");
        headers.set(
          "Content-Security-Policy",
          "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' https://accounts.google.com",
        );
        return new Response(
          consent(details, handle, auth.scope.includes("notes:write"), auth.scope.includes("files:manage")),
          { headers },
        );
      }
      const h = form?.get("handle");
      ensure(h && req.headers.get("origin") === p.origin, "invalid_consent", 403);
      const key = "mcp-consent:" + (await hash(h));
      ensure(state.get(key) === (await this.stamp), "invalid_consent", 403);
      if (form?.get("decision") !== "approve") {
        const denied = await api.denyConsent(req, h);
        state.del(key);
        return new Response(null, { status: 302, headers: denied.headers });
      }
      const approval = await api.approveConsent(req, h);
      state.del(key);
      const data: Connect = { verifier: randomId(), nonce: randomId(), policy: await this.stamp };
      const upstream = await api.beginUpstream(approval.request, { headers: approval.headers, data });
      const url = await googleLink(
        this.env,
        "mcp." + upstream.state,
        data.nonce,
        data.verifier,
        false,
        redirectUri,
        true,
      );
      upstream.headers.set("Location", url);
      upstream.headers.set("Referrer-Policy", "no-referrer");
      return new Response(null, { status: 302, headers: upstream.headers });
    } catch (e) {
      if (e instanceof AuthorizationError) return response({ error: "invalid_authorization" }, 400);
      throw e;
    }
  }
  async finish(req: Request, redirectUri: string) {
    const url = new URL(req.url);
    const state = url.searchParams.get("state");
    ensure(state && /^mcp\.[\w-]{43}$/.test(state), "invalid_state", 400);
    url.searchParams.set("state", state.slice(4));
    let resume;
    try {
      resume = await this.api.finishUpstream<Connect>(new Request(url.href, { headers: req.headers }));
    } catch {
      return page("登录已失效", "请从发起连接的客户端再试一次。", 403);
    }
    const { request: auth, data, headers } = resume;
    const code = url.searchParams.get("code");
    ensure(
      data && data.policy === (await this.stamp) && auth.resource === resource(this.p),
      "invalid_consent",
      403,
    );
    if (!code || url.searchParams.has("error")) {
      headers.set("Location", authorizationErrorRedirect(auth, "access_denied"));
      return new Response(null, { status: 302, headers });
    }
    const identity = await redeemGoogle(this.env, code, data.nonce, data.verifier, redirectUri, true);
    ensure(identity.sub === this.sub, "account_denied", 403);
    const client = target(auth.redirectUri);
    ensure(client && auth.scope.every((s) => scopes(this.p).includes(s)), "invalid_request", 400);
    const id = randomId(),
      props: Binding = { id, policy: await this.stamp };
    const { redirectTo } = await this.api.completeAuthorization({
      request: auth,
      userId: await hash(this.sub),
      scope: auth.scope,
      metadata: { device: id },
      props,
      revokeExistingGrants: false,
    });
    const expires = Date.now() + idle;
    const entry: Stored = {
      id,
      name:
        "MCP · " +
        client +
        (auth.scope.includes("files:manage")
          ? " · 文件管理"
          : auth.scope.includes("notes:write")
            ? " · 读写"
            : " · 只读"),
      expires,
      mcp: props.policy,
    };
    this.state.set("device:" + id, entry, expires);
    headers.set("Referrer-Policy", "no-referrer");
    headers.set("Location", redirectTo);
    return new Response(null, { status: 302, headers });
  }
  async validate(req: Request): Promise<NotesSession | undefined> {
    const token = req.headers.get("authorization")?.match(/^Bearer ([^\s]{8,4096})$/i)?.[1];
    if (!token) return;
    const grant = await this.server.validateToken<Binding>(resource(this.p), token, this.env);
    if (
      !grant ||
      !grant.scope.includes("notes:read") ||
      grant.userId !== (await hash(this.sub)) ||
      grant.props?.policy !== (await this.stamp) ||
      !validID(grant.props.id)
    )
      return;
    const id = grant.props.id;
    const row = this.state.get<Stored>("device:" + id);
    if (!row || row.id !== id || row.mcp !== grant.props.policy) return;
    if (row.expires < Date.now() + idle - 86400000) {
      row.expires = Date.now() + idle;
      this.state.set("device:" + id, row, row.expires);
    }
    const write = this.p.write && grant.scope.includes("notes:write");
    return {
      id,
      vault: this.p.vault,
      write,
      manage: write && !!this.p.manage && grant.scope.includes("files:manage"),
    };
  }
}
