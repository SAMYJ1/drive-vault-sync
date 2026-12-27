import { receiveBinary, binaryResponse } from "./bytes";
import { DurableObject } from "cloudflare:workers";
import {
  SyncError,
  ensure,
  challenge,
  hash,
  randomId,
  validID,
  LOGIN_ACTION,
  MAX_SIZE,
  type Action,
} from "../shared/protocol";
import {
  configured,
  googleLink,
  parseCookie,
  redeemGoogle,
  refreshGoogle,
  revokeGoogle,
  safeEqual,
  seal,
  unseal,
  type Grant,
} from "./google";
import { landing, page, redirect, response, tabStart, tabReturn } from "./page";
import { boundCallback, callbackPath } from "./origins";
import { Drive } from "./drive";
import {
  AgentLogin,
  loginRequired,
  metadataDoc,
  mcpPaths,
  policy,
  provider,
  type MCPConfig,
} from "./mcp-auth";
import { RecallIndex } from "./memory-index";
import { Notes } from "./notes";
import { serveNotes } from "./mcp";

type Env = MCPConfig & { COORDINATORS?: DurableObjectNamespace<VaultCoordinator> };
type Flow = {
  redirectUri: string;
  grantRevision: string;
  consent: boolean;
  challenge: string;
  deviceName: string;
  vault: string;
  until: number;
  stage: "new" | "google" | "ticket";
  cookie?: string;
  tabHash?: string;
  pkce?: string;
  nonce?: string;
  ticket?: string;
  grant?: string;
};
type Owner = {
  sub: string;
  email: string;
  token: string;
  needsLogin?: boolean;
  revision?: string;
  refreshedAt?: number;
  expiresAt?: number;
};
type Session = {
  id: string;
  mcp?: string;
  name: string;
  proof: string;
  expires: number;
  access?: string;
  until?: number;
};
const cookieName = "__Host-drive-flow";
const minute = 60000;
const validProof = (x: unknown): x is string => typeof x === "string" && /^[a-zA-Z0-9_-]{43}$/.test(x);

async function boundedBody(request: Request, limit: number) {
  const declared = request.headers.get("content-length");
  ensure(!declared || Number(declared) <= limit, "too_large", 413);
  const input = request.body?.getReader();
  ensure(input);
  let length = 0,
    str = "";
  const decode = new TextDecoder("utf-8", { fatal: true });
  while (true) {
    const { value, done } = await input.read();
    if (done) break;
    length += value.byteLength;
    ensure(length <= limit, "too_large", 413);
    str += decode.decode(value, { stream: true });
  }
  return str + decode.decode();
}
async function readJSON(request: Request) {
  const limit = new URL(request.url).pathname === "/v1/sync" ? MAX_SIZE * 6 + 16000 : 8192;
  ensure(
    request.headers.get("content-type")?.split(";")[0].trim() === "application/json",
    "json_required",
    415,
  );
  const text = await boundedBody(request, limit);
  let obj;
  try {
    obj = JSON.parse(text);
  } catch {
    throw new SyncError("bad_json");
  }
  ensure(obj && typeof obj === "object" && !Array.isArray(obj));
  return obj;
}

export class VaultCoordinator extends DurableObject<Env> {
  private sql = this.ctx.storage.sql;
  private tail = Promise.resolve();
  private access?: { access: string; until: number };
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql.exec("CREATE TABLE IF NOT EXISTS state (k TEXT PRIMARY KEY,v TEXT NOT NULL,expires INTEGER)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS expiry ON state(expires)");
  }
  get<T>(id: string): T | undefined {
    const row = this.sql
      .exec("SELECT v FROM state WHERE k=? AND (expires IS NULL OR expires>?)", id, Date.now())
      .toArray()[0];
    if (row) return JSON.parse(String(row.v));
  }
  set(id: string, value: unknown, expires: number | null = null) {
    this.sql.exec("INSERT OR REPLACE INTO state VALUES (?,?,?)", id, JSON.stringify(value), expires);
  }
  del(id: string) {
    this.sql.exec("DELETE FROM state WHERE k=?", id);
  }
  private limitAgentLogin() {
    const bucket = "mcp-limit:" + Math.floor(Date.now() / minute);
    const count = this.get<number>(bucket) ?? 0;
    ensure(count < 24, "rate_limit", 429);
    this.set(bucket, count + 1, Date.now() + 2 * minute);
  }
  fetch(req: Request): Promise<Response> {
    const pending = this.tail.then(() => this.handle(req));
    this.tail = pending.then(
      () => undefined,
      () => undefined,
    );
    return pending.catch((error) => {
      const fault = error instanceof SyncError ? error : new SyncError("service_unavailable", 503);
      if (req.method === "GET" || new URL(req.url).pathname === "/oauth/finish")
        return page(
          "未完成登录",
          "请返回插件重新登录。若已过期，请重新发起授权。\n" + fault.code,
          fault.status,
        );
      return response({ error: fault.code }, fault.status);
    });
  }
  private async driveFor(owner: Owner) {
    ensure(!owner.needsLogin, "reauthorize", 401);
    if (!this.access || this.access.until < Date.now()) {
      try {
        const t = await refreshGoogle(
          this.env,
          await unseal(this.env.WRAP_KEY, owner.token, "grant:" + owner.sub),
        );
        if (t.replacement)
          this.set("owner", {
            ...owner,
            token: await seal(this.env.WRAP_KEY, t.replacement, "grant:" + owner.sub),
          });
        this.access = { access: t.access, until: t.until };
      } catch (e) {
        if (e instanceof SyncError && e.code === "reauthorize")
          this.set("owner", { ...owner, needsLogin: true });
        throw e;
      }
    }
    const store = {
      scan: <T>(prefix: string) =>
        this.sql
          .exec(
            "SELECT v FROM state WHERE k>=? AND k<? AND (expires IS NULL OR expires>?)",
            prefix,
            prefix + "\uffff",
            Date.now(),
          )
          .toArray()
          .map((row) => JSON.parse(String(row.v)) as T),
      schedule: async (at: number) => {
        const prev = await this.ctx.storage.getAlarm();
        if (prev === null || prev > at) await this.ctx.storage.setAlarm(at);
      },
      get: <T>(k: string) => this.get<T>(k),
      set: (k: string, v: unknown, e?: number) => this.set(k, v, e),
      del: (k: string) => this.del(k),
      transaction: (f: () => void) => this.ctx.storage.transactionSync(f),
    };
    const p = policy(this.env, this.env.APP_ORIGIN.replace(/\/$/, ""));
    return new Drive(
      this.access.access,
      store,
      p ? new RecallIndex(store, this.env.WRAP_KEY, p.vault.id) : undefined,
    );
  }
  async alarm() {
    const cleanup = this.tail.then(async () => {
      const owner = this.get<Owner>("owner");
      if (!owner || owner.needsLogin) {
        await this.ctx.storage.setAlarm(Date.now() + 86400000);
        return;
      }
      try {
        await (await this.driveFor(owner)).recovery().expire();
      } catch {
        this.access = undefined;
        await this.ctx.storage.setAlarm(Date.now() + 60 * minute);
      }
    });
    this.tail = cleanup.then(
      () => undefined,
      () => undefined,
    );
    await cleanup;
  }
  private async handle(req: Request) {
    const { pathname: p, searchParams: q, origin } = new URL(req.url);
    const callback = callbackPath(this.env);
    const redirectUri = boundCallback(this.env, origin);
    ensure(redirectUri, "unapproved_origin", 403);
    const revision = this.env.GRANT_REVISION ?? "";
    this.sql.exec("DELETE FROM state WHERE expires IS NOT NULL AND expires<=?", Date.now());
    const owner = this.get<Owner>("owner");
    if (owner && this.env.ALLOWED_SUB_SHA256)
      ensure((await hash(owner.sub)) === this.env.ALLOWED_SUB_SHA256, "account_denied", 403);
    if (p === "/oauth/register") {
      this.limitAgentLogin();
      return response({ ok: true });
    }
    if (
      p === "/mcp" ||
      p === "/oauth/authorize" ||
      (p === callback && q.get("state")?.startsWith("mcp."))
    ) {
      const settings = policy(this.env, origin);
      ensure(settings, "not_found", 404);
      if (!owner && p === "/mcp") return loginRequired(settings);
      ensure(owner && !owner.needsLogin, "connect_obsidian_first", 403);
      const auth = new AgentLogin(this.env, settings, owner.sub, this);
      if (p === callback) return auth.finish(req, redirectUri);
      if (p === "/oauth/authorize") {
        this.limitAgentLogin();
        if (req.method === "GET") return auth.authorize(req, redirectUri);
        ensure(
          req.method === "POST" &&
            req.headers.get("content-type")?.split(";")[0] === "application/x-www-form-urlencoded",
          "bad_form",
        );
        return auth.authorize(req, redirectUri, new URLSearchParams(await boundedBody(req, 4096)));
      }
      const session = await auth.validate(req);
      if (!session) return loginRequired(settings);
      if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
      ensure(req.headers.get("content-type")?.split(";")[0] === "application/json", "json_required", 415);
      const body = await boundedBody(req, 900000);
      const headers = new Headers(req.headers);
      for (const h of ["Authorization", "Cookie", "Content-Length"]) headers.delete(h);
      return serveNotes(
        new Request(req.url, { method: "POST", headers, body }),
        session.write,
        !!settings.manage,
        async () => new Notes(session, this, await this.driveFor(owner)),
        () => {
          this.access = undefined;
        },
      );
    }
    if (p === "/v1/login") {
      const b = await readJSON(req);
      ensure(
        validProof(b.challenge) &&
          typeof b.deviceName === "string" &&
          b.deviceName.length <= 64 &&
          typeof b.vault === "string" &&
          b.vault.length <= 180,
      );
      const count = this.get<number>("limit") ?? 0;
      ensure(count < 40, "rate_limit", 429);
      this.set("limit", count + 1, (Math.floor(Date.now() / minute) + 1) * minute);
      const tx = randomId();
      const flow: Flow = {
        redirectUri,
        grantRevision: revision,
        consent:
          !owner || !!owner.needsLogin || (owner.revision ?? "") !== revision || b.renewGrant === true,
        challenge: b.challenge,
        deviceName: b.deviceName,
        vault: b.vault,
        until: Date.now() + 5 * minute,
        stage: "new",
      };
      this.set("tx:" + tx, flow, flow.until);
      return response({ tx, until: flow.until });
    }
    if (p === "/oauth/start") {
      const tx = q.get("tx");
      ensure(validProof(tx));
      const flow = this.get<Flow>("tx:" + tx);
      ensure(
        flow?.stage === "new" && flow.redirectUri === redirectUri && flow.grantRevision === revision,
        "login_start_expired",
        410,
      );
      const cookie = randomId(),
        pkce = randomId(),
        nonce = randomId();
      const state = randomId();
      const tab =
        flow.deviceName === "iPhone / iPad" || /iPad|iPhone|iPod/i.test(req.headers.get("user-agent") ?? "")
          ? randomId()
          : undefined;
      const url = await googleLink(this.env, state, nonce, pkce, flow.consent, flow.redirectUri);
      this.set("state:" + state, tx, flow.until);
      this.set(
        "tx:" + tx,
        {
          ...flow,
          stage: "google",
          cookie: await hash(cookie),
          tabHash: tab ? await hash(tab) : undefined,
          pkce,
          nonce,
        },
        flow.until,
      );
      const setCookie = cookieName + "=" + cookie + "; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=300";
      return tab ? tabStart(url, state, tab, randomId(), setCookie) : redirect(url, setCookie);
    }
    if (p === callback || p === "/oauth/finish") {
      let params = q;
      if (p === "/oauth/finish") {
        ensure(req.headers.get("origin") === origin, "wrong_origin", 403);
        ensure(
          req.headers.get("content-type")?.split(";")[0] === "application/x-www-form-urlencoded",
          "bad_form",
        );
        params = new URLSearchParams(await boundedBody(req, 8192));
      }
      const state = params.get("state");
      ensure(validProof(state), "invalid_state_parameter", 410);
      const tx = this.get<string>("state:" + state);
      const flow = tx ? this.get<Flow>("tx:" + tx) : undefined;
      const cookie = parseCookie(req, cookieName);
      ensure(
        tx &&
          flow?.stage === "google" &&
          flow.cookie &&
          flow.redirectUri === redirectUri &&
          flow.grantRevision === revision,
        "login_state_unavailable",
        410,
      );
      const code = params.get("code");
      ensure(code && !params.has("error"), "login_cancelled", 403);
      if (p === "/oauth/finish") {
        const tab = params.get("tab");
        ensure(
          flow.tabHash && validProof(tab) && safeEqual(flow.tabHash, await hash(tab)),
          "browser_tab_missing",
          410,
        );
      } else if (flow.tabHash) {
        // A tab-bound proof survives a cross-site return that drops cookies.
        // Prefer the HttpOnly cookie when it arrived intact.
        if (!cookie || !safeEqual(flow.cookie, await hash(cookie))) return tabReturn(randomId());
      } else {
        ensure(cookie, "browser_cookie_missing", 410);
        ensure(safeEqual(flow.cookie, await hash(cookie)), "browser_cookie_mismatch", 410);
      }
      this.del("state:" + state);
      this.del("tx:" + tx);
      const grant = await redeemGoogle(this.env, code, flow.nonce!, flow.pkce!, flow.redirectUri);
      ensure(!owner || grant.sub === owner.sub, "account_denied", 403);
      ensure(
        grant.refresh ||
          (owner && !owner.needsLogin && (owner.revision ?? "") === revision && !flow.consent),
        "grant_missing",
        403,
      );
      const ticket = randomId(),
        until = Date.now() + 90000;
      this.set(
        "tx:" + tx,
        {
          stage: "ticket",
          grantRevision: revision,
          redirectUri,
          consent: flow.consent,
          challenge: flow.challenge,
          deviceName: flow.deviceName,
          ticket: await hash(ticket),
          grant: await seal(this.env.WRAP_KEY, JSON.stringify(grant), "login:" + tx),
          until,
        },
        until,
      );
      const href =
        "obsidian://" + LOGIN_ACTION + "?" + new URLSearchParams({ vault: flow.vault, tx: tx!, ticket });
      const result = page(
        "Google 已授权",
        "只在刚刚发起登录的设备上打开。请在 90 秒内返回 Obsidian 完成连接。\n\n设备 · " + flow.deviceName,
        200,
        href,
      );
      result.headers.set("Set-Cookie", cookieName + "=; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=0");
      return result;
    }
    if (p !== "/v1/exchange" && !req.headers.has("authorization"))
      throw new SyncError("login_required", 401);
    if (p === "/v1/exchange") {
      const b = await readJSON(req);
      ensure(validProof(b.ticket) && validProof(b.tx) && validProof(b.verifier));
      const flow = this.get<Flow>("tx:" + b.tx);
      ensure(
        flow?.stage === "ticket" &&
          flow.redirectUri === redirectUri &&
          flow.grantRevision === revision &&
          flow.ticket &&
          flow.grant &&
          safeEqual(flow.ticket, await hash(b.ticket)) &&
          safeEqual(flow.challenge, await challenge(b.verifier)),
        "login_expired",
        410,
      );
      const grant = JSON.parse(await unseal(this.env.WRAP_KEY, flow.grant, "login:" + b.tx)) as Grant;
      ensure(!owner || owner.sub === grant.sub, "account_denied", 403);
      if (this.env.ALLOWED_SUB_SHA256)
        ensure((await hash(grant.sub)) === this.env.ALLOWED_SUB_SHA256, "account_denied", 403);
      // A testing-to-production transition must replace the old grant before it
      // is recorded as complete. Exercise the new refresh token immediately.
      if (grant.refresh) {
        const fresh = await refreshGoogle(this.env, grant.refresh);
        if (fresh.replacement) grant.refresh = fresh.replacement;
      }
      const token = grant.refresh
        ? await seal(this.env.WRAP_KEY, grant.refresh, "grant:" + grant.sub)
        : owner?.token;
      ensure(token && flow.until > Date.now(), "login_expired", 410);
      const id = randomId(),
        secret = randomId(),
        proof = await hash(secret);
      const session: Session = { id, proof, name: flow.deviceName, expires: Date.now() + 90 * 86400000 };
      this.ctx.storage.transactionSync(() => {
        this.del("tx:" + b.tx);
        this.set("owner", {
          email: grant.email,
          sub: grant.sub,
          token,
          revision,
          refreshedAt: grant.refresh ? Date.now() : owner?.refreshedAt,
          expiresAt: grant.refresh ? grant.expiresAt : owner?.expiresAt,
        });
        this.set("device:" + id, session, session.expires);
      });
      this.access = undefined;
      return response({ device: id, secret, account: await hash(grant.sub), email: grant.email });
    }
    const auth = req.headers.get("authorization")?.match(/^Bearer ([\w-]{43})\.([\w-]{43})$/);
    ensure(auth && owner, "login_required", 401);
    const s = this.get<Session>("device:" + auth[1]);
    ensure(s && !s.mcp, "device_revoked", 401);
    const supplied = await hash(auth[2]);
    if (p === "/v1/session") {
      ensure(safeEqual(s.proof, supplied), "device_revoked", 401);
      const access = randomId();
      // Keep active devices signed in. Expire abandoned credentials after 90 idle days.
      s.expires = Date.now() + 90 * 86400000;
      s.access = await hash(access);
      s.until = Date.now() + 15 * minute;
      this.set("device:" + s.id, s, s.expires);
      return response({ access, until: s.until, account: await hash(owner.sub) });
    }
    ensure(
      s.access && s.until && s.until > Date.now() && safeEqual(s.access, supplied),
      "session_expired",
      401,
    );
    const a: Action =
      req.headers.get("content-type")?.split(";")[0].trim() === "application/octet-stream"
        ? await receiveBinary(req)
        : await readJSON(req);

    if (a.kind === "renameDevice") {
      ensure(
        typeof a.name === "string" &&
          a.name.trim().length > 0 &&
          a.name.length <= 48 &&
          !/[\x00-\x1f\x7f]/.test(a.name),
      );
      s.name = a.name.trim();
      this.set("device:" + s.id, s, s.expires);
      return response({ ok: true });
    }
    if (a.kind === "devices") {
      const devices = this.sql
        .exec("SELECT v FROM state WHERE k LIKE 'device:%'")
        .toArray()
        .map((row) => {
          const { id, name, expires } = JSON.parse(String(row.v)) as Session;
          return { id, name, expires, current: s.id === id };
        });
      return response({
        devices,
        grant: {
          renewed: owner.refreshedAt,
          expiresAt: owner.expiresAt,
          needsLogin: !!owner.needsLogin || (owner.revision ?? "") !== revision,
        },
      });
    }
    if (a.kind === "revoke") {
      ensure(validProof(a.device));
      this.del("device:" + a.device);
      return response({ ok: true });
    }
    if (a.kind === "disconnect") {
      await revokeGoogle(await unseal(this.env.WRAP_KEY, owner.token, "grant:" + owner.sub));
      this.access = undefined;
      this.sql.exec(
        "DELETE FROM state WHERE k='owner' OR k LIKE 'device:%' OR k LIKE 'tx:%' OR k LIKE 'state:%'",
      );
      return response({ ok: true });
    }
    const drive = await this.driveFor(owner);
    try {
      const result = await drive.run(a, s.id);
      if ("content" in result && result.content instanceof ArrayBuffer)
        return binaryResponse(result.content);
      return response(result);
    } catch (e) {
      if (e instanceof SyncError && e.status === 401) this.access = undefined;
      throw e;
    }
  }
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const u = new URL(req.url),
      p = u.pathname;
    if (req.method === "GET" && (p === "/" || p === "/privacy")) return landing(p === "/privacy");
    if (p === "/health" && req.method === "GET")
      return response({ ok: true, version: __VERSION__, configured: configured(env) });
    const agent =
      mcpPaths.has(p) || (p === callbackPath(env) && u.searchParams.get("state")?.startsWith("mcp."));
    if (
      !agent &&
      !(
        (req.method === "GET" && ["/oauth/start", callbackPath(env)].includes(p)) ||
        (req.method === "POST" &&
          ["/v1/login", "/v1/exchange", "/v1/session", "/v1/sync", "/oauth/finish"].includes(p))
      )
    )
      return response({ error: "not_found" }, 404);
    if (!configured(env) || !boundCallback(env, u.origin))
      return response({ error: "not_configured" }, 503);
    const ns =
      env.COORDINATORS ??
      (ctx.exports as unknown as { VaultCoordinator: DurableObjectNamespace<VaultCoordinator> })
        .VaultCoordinator;
    try {
      const owner = ns.getByName("account:" + (await hash(env.ALLOWED_EMAIL.toLowerCase())));
      if (agent) {
        const config = policy(env, u.origin);
        if (!config) return response({ error: "not_found" }, 404);
        if (p.startsWith("/.well-known/oauth-protected-resource")) {
          const result = response(metadataDoc(config));
          result.headers.set("Access-Control-Allow-Origin", "*");
          return result;
        }
        if (
          p === "/oauth/register" ||
          p === "/oauth/token" ||
          p === "/.well-known/oauth-authorization-server"
        ) {
          if (p === "/oauth/register" && req.method === "POST") {
            const permit = await owner.fetch(new Request(req.url, { method: "POST" }));
            if (!permit.ok) return permit;
          }
          if (req.method === "POST") {
            const body = await boundedBody(req, 16384);
            const headers = new Headers(req.headers);
            headers.delete("Content-Length");
            req = new Request(req.url, { method: req.method, headers, body });
          }
          return await provider(config).fetch(req, env, ctx);
        }
        if (p === "/mcp") {
          const origin = req.headers.get("origin");
          if (origin && origin !== u.origin && origin !== "https://chatgpt.com")
            return response({ error: "wrong_origin" }, 403);
          if (!req.headers.has("authorization")) return loginRequired(config);
        }
      }
      return await owner.fetch(req);
    } catch (e) {
      if (e instanceof SyncError) return response({ error: e.code }, e.status);
      return response({ error: "service_unavailable" }, 503);
    }
  },
};
