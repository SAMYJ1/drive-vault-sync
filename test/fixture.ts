import { metaHeader, packet } from "../src/shared/binary";
import { sizeOf, type Content } from "../src/shared/content";
import { Miniflare, Request as MFRequest, Response as MFResponse } from "miniflare";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { readFileSync } from "node:fs";
import { challenge, randomId, hash } from "../src/shared/protocol";
import assert from "node:assert/strict";
type MockFile = {
  id: string;
  version: string;
  name: string;
  parents: string[];
  mimeType: string;
  appProperties: Record<string, string>;
  shared: boolean;
  trashed: boolean;
  ownedByMe: boolean;
  size?: string;
  sha256Checksum?: string;
  body?: Content;
};
const json = (o: unknown, status = 200) => MFResponse.json(o, { status });
const reply = ({ body, ...file }: MockFile) => file;
const scope = "https://www.googleapis.com/auth/drive.file";
export async function fixture(
  persist?: string,
  publicOrigin = "https://lab.invalid",
  deployment: Record<string, string> = {},
) {
  const keys = await generateKeyPair("RS256", { extractable: true });
  const jwk = { ...(await exportJWK(keys.publicKey)), kid: "local", alg: "RS256", use: "sig" };
  const env = {
    APP_ORIGIN: publicOrigin,
    ALLOWED_EMAIL: "owner@example.invalid",
    WRAP_KEY: randomId(),
    GOOGLE_CLIENT_ID: "test-client",
    GOOGLE_CLIENT_SECRET: randomId(),
    ...deployment,
  };
  const db = new Map<string, MockFile>();
  const fake = {
    issued: 0,
    offline: false,
    dropNext: false,
    failBeforeCommit: false,
    lastTarget: "",
    rateLimited: false,
    hideFile: "",
    incomplete: false,
    missingScope: false,
    revoked: false,
    replaceEmail: "",
    skipRefresh: false,
    identity: "lab-account",
    refreshCount: 0,
    writes: 0,
    badUploadLocation: false,
    backupFailure: false,
    trashFailure: false,
    sessions: 0,
    nextId: "",
  };
  const codes = new Map<string, URL>();
  const pending = new Map<string, { meta: MockFile; id?: string; url: URL; method: string }>();
  const mock = async (r: MFRequest): Promise<MFResponse> => {
    const u = new URL(r.url);
    if (u.hostname === "upload.oaiusercontent.com") {
      assert(!r.headers.get("authorization"));
      assert(!r.headers.get("cookie"));
      if (u.pathname === "/too-big")
        return new MFResponse("big", { headers: { "Content-Length": String(25 * 1024 * 1024) } });
      if (u.pathname === "/next")
        return new MFResponse(null, {
          status: 302,
          headers: { Location: "https://other.invalid/already-blocked" },
        });
      return new MFResponse(new Uint8Array([0, 255, 1, 2, 3]), {
        headers: { "Content-Type": "application/octet-stream", "Content-Length": "5" },
      });
    }
    if (u.href === "https://www.googleapis.com/oauth2/v3/certs") return json({ keys: [jwk] });
    if (u.href === "https://oauth2.googleapis.com/revoke") {
      fake.revoked = true;
      return json({});
    }
    if (u.href === "https://oauth2.googleapis.com/token") {
      const p = new URLSearchParams(await r.text());
      if (p.get("client_id") !== "test-client" || p.get("client_secret") !== env.GOOGLE_CLIENT_SECRET)
        return json({ error: "invalid_client" }, 400);
      if (p.get("grant_type") === "refresh_token") {
        fake.refreshCount++;
        if (fake.revoked || p.get("refresh_token") !== "lab-refresh")
          return json({ error: "invalid_grant" }, 400);
        return json({ access_token: "lab-access", expires_in: 3600, scope });
      }
      const code = p.get("code")!;
      const auth = codes.get(code);
      if (
        !auth ||
        auth.searchParams.get("code_challenge") !== (await challenge(p.get("code_verifier")!)) ||
        auth.searchParams.get("redirect_uri") !== p.get("redirect_uri")
      )
        return json({ error: "invalid_grant" }, 400);
      codes.delete(code);
      const token = await new SignJWT({
        email: fake.replaceEmail || env.ALLOWED_EMAIL,
        email_verified: true,
        nonce: auth.searchParams.get("nonce"),
      })
        .setProtectedHeader({ alg: "RS256", kid: "local" })
        .setSubject(fake.identity)
        .setAudience("test-client")
        .setIssuer("https://accounts.google.com")
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(keys.privateKey);
      fake.issued++;
      return json({
        id_token: token,
        access_token: "lab-access",
        refresh_token: fake.skipRefresh ? undefined : "lab-refresh",
        scope: fake.missingScope ? "email" : scope,
      });
    }
    if (u.hostname !== "www.googleapis.com" || r.headers.get("authorization") !== "Bearer lab-access")
      return json({}, 401);
    if (fake.offline) return json({}, 503);
    if (u.pathname.endsWith("/generateIds")) {
      const id = fake.nextId || randomId();
      fake.nextId = "";
      return json({ ids: [id] });
    }
    const id = u.pathname.split("/files/")[1];
    if (r.method === "GET" && !id) {
      const query = u.searchParams.get("q")!;
      const value = query.split("value='")[1]?.split("'")[0];
      const k = query.includes("'dvsType'") ? "dvsType" : "dvsRoot";
      const files = [...db.values()].filter(
        (x) => x.id !== fake.hideFile && !x.trashed && x.appProperties[k] === value,
      );
      const start = Number(u.searchParams.get("pageToken") || 0);
      return json({
        files: files.slice(start, start + 2).map(reply),
        nextPageToken: files.length > start + 2 ? String(start + 2) : undefined,
        incompleteSearch: fake.incomplete,
      });
    }
    if (r.method === "POST" && id?.endsWith("/copy")) {
      if (fake.backupFailure) return json({}, 503);
      const old = db.get(id.slice(0, -5));
      if (!old || old.trashed) return json({}, 404);
      const data = (await r.json()) as MockFile;
      if (db.has(data.id)) return json({}, 409);
      const copy = {
        ...old,
        ...data,
        version: "1",
        appProperties: { ...old.appProperties, ...data.appProperties },
      };
      db.set(data.id, copy);
      return json(reply(copy));
    }
    if (r.method === "PATCH" && id && !u.pathname.startsWith("/upload/")) {
      if (fake.trashFailure) return json({}, 503);
      const file = db.get(id);
      if (!file) return json({}, 404);
      const patch = (await r.json()) as { trashed: boolean };
      if (!patch.trashed) return json({}, 400);
      file.trashed = true;
      return json(reply(file));
    }
    if (r.method === "GET" && id) {
      const existing = db.get(id);
      if (!existing) return json({}, 404);
      if (u.searchParams.get("alt") === "media") return new MFResponse(existing.body ?? "");
      return json(reply(existing));
    }
    if (u.pathname.startsWith("/upload/")) {
      if (fake.rateLimited) return json({}, 429);
      let data: MockFile,
        body: Content,
        method = r.method,
        requestId = id,
        query = u.searchParams;
      if (u.searchParams.get("uploadType") === "resumable") {
        const key = randomId();
        pending.set(key, { meta: (await r.json()) as MockFile, id, url: u, method });
        fake.sessions++;
        return new MFResponse(null, {
          status: 200,
          headers: {
            location: fake.badUploadLocation
              ? "https://wrong.invalid/"
              : "https://www.googleapis.com/upload/drive/v3/files?upload_id=" + key,
          },
        });
      }
      if (method === "PUT") {
        const req = pending.get(u.searchParams.get("upload_id")!);
        if (!req) return json({}, 404);
        data = req.meta;
        requestId = req.id!;
        method = req.method;
        query = req.url.searchParams;
        body = await r.arrayBuffer();
      } else {
        const boundary = r.headers.get("content-type")!.split("boundary=")[1];
        const bytes = Buffer.from(await r.arrayBuffer());
        const start = bytes.indexOf("\r\n\r\n") + 4;
        const between = bytes.indexOf("\r\n--" + boundary, start);
        const end = bytes.lastIndexOf("\r\n--" + boundary + "--");
        data = JSON.parse(bytes.subarray(start, between).toString());
        const payload = bytes.subarray(bytes.indexOf("\r\n\r\n", between) + 4, end);
        body =
          data.mimeType === "text/markdown" ? payload.toString("utf8") : new Uint8Array(payload).buffer;
      }
      const target = requestId ?? data.id;
      fake.lastTarget = target;
      if (fake.failBeforeCommit) return json({}, 503);
      const prev = db.get(target);
      if (prev && method === "POST") return json({}, 409);
      if (method === "PATCH" && !prev) return json({}, 404);
      const parents = query.has("addParents")
        ? [query.get("addParents")!]
        : (prev?.parents ?? data.parents);
      const file: MockFile = {
        ...data,
        id: target,
        shared: false,
        ownedByMe: true,
        trashed: false,
        version: String(Number(prev?.version ?? 0) + 1),
        body,
        size: String(sizeOf(body)),
        sha256Checksum: await hash(body),
        parents,
      };
      db.set(target, file);
      fake.writes++;
      if (fake.dropNext) {
        fake.dropNext = false;
        return json({}, 503);
      }
      return json(reply(file));
    }
    if (r.method === "POST" && !id) {
      const item = (await r.json()) as MockFile;
      if (db.has(item.id)) return json({}, 409);
      const obj = {
        ...item,
        version: "1",
        ownedByMe: true,
        trashed: false,
        shared: false,
        parents: item.parents ?? ["top-root"],
      };
      db.set(obj.id, obj);
      return json(obj);
    }
    return json({}, 400);
  };
  const start = () =>
    new Miniflare({
      host: "127.0.0.1",
      name: "vault-test",
      script: readFileSync("dist/worker.mjs", "utf8"),
      modules: true,
      compatibilityDate: "2026-07-21",
      compatibilityFlags: ["global_fetch_strictly_public"],
      bindings: env,
      kvNamespaces: ["OAUTH_KV"],
      cf: false,
      outboundService: mock,
      durableObjects: { COORDINATORS: { className: "VaultCoordinator", useSQLite: true } },
      durableObjectsPersist: persist ?? false,
    });
  let mf = start();
  await mf.ready;
  const dispatch = (
    path: string,
    body?: unknown,
    auth?: string,
    cookie?: string,
    binaryHeader?: string,
  ) => {
    const upload =
      path === "/v1/sync" && !binaryHeader && body
        ? packet(body as import("../src/shared/protocol").Action)
        : undefined;
    const metadata = binaryHeader ?? upload?.header;
    return mf.dispatchFetch(publicOrigin + path, {
      method: body ? "POST" : "GET",
      redirect: "manual",
      body: metadata ? (upload?.body ?? (body as ArrayBuffer)) : body ? JSON.stringify(body) : undefined,
      headers: {
        "Content-Type": metadata ? "application/octet-stream" : "application/json",
        ...(metadata ? { [metaHeader]: metadata } : {}),
        ...(auth ? { authorization: "Bearer " + auth } : {}),
        ...(cookie ? { cookie } : {}),
      },
    });
  };
  const issue = (google: URL) => {
    const code = randomId();
    codes.set(code, google);
    return (
      (deployment.OAUTH_CALLBACK_PATH ?? "/oauth/callback") +
      "?state=" +
      google.searchParams.get("state") +
      "&code=" +
      code
    );
  };
  const browser = async (tx: string, wrongCookie = false) => {
    const open = await dispatch("/oauth/start?tx=" + tx);
    assert.equal(open.status, 302);
    const google = new URL(open.headers.get("location")!);
    assert.equal(google.origin, "https://accounts.google.com");
    assert.equal(google.searchParams.get("scope"), "openid email " + scope);
    const cookie = open.headers.get("set-cookie")!.split(";")[0];
    return dispatch(issue(google), undefined, undefined, wrongCookie ? "" : cookie);
  };
  const begin = async () => {
    const verifier = randomId();
    const req = await dispatch("/v1/login", {
      vault: "DriveSyncLab",
      deviceName: "Test device",
      challenge: await challenge(verifier),
    });
    assert.equal(req.status, 200);
    const { tx } = (await req.json()) as { tx: string };
    return { tx, verifier };
  };
  const handoff = async () => {
    const { tx, verifier } = await begin();
    const res = await browser(tx);
    const html = await res.text();
    assert.equal(res.status, 200, html.slice(-280));
    assert(!html.includes("lab-refresh") && !html.includes("lab-access"));
    const ticket = html.match(/ticket=([\w-]+)/)![1];
    return { tx, ticket, verifier };
  };
  const connect = async () => {
    const link = await dispatch("/v1/exchange", await handoff());
    assert.equal(link.status, 200);
    const { device, secret } = (await link.json()) as { device: string; secret: string };
    const session = await dispatch("/v1/session", {}, device + "." + secret);
    assert.equal(session.status, 200);
    const { access } = (await session.json()) as { access: string };
    const api = async (body: unknown, status = 200) => {
      const res = await dispatch("/v1/sync", body, device + "." + access);
      const data = (
        res.headers.get("content-type") === "application/octet-stream"
          ? { content: await res.arrayBuffer() }
          : await res.json()
      ) as Record<string, any>;
      assert.equal(res.status, status, JSON.stringify(data).slice(0, 160));
      return data;
    };
    return {
      device,
      secret,
      api,
      raw: (data: ArrayBuffer, metadata: string) =>
        dispatch("/v1/sync", data, device + "." + access, undefined, metadata),
    };
  };
  return {
    db,
    http: (path: string, init: Parameters<typeof mf.dispatchFetch>[1] = {}) =>
      mf.dispatchFetch(publicOrigin + path, { redirect: "manual", ...init }),
    deploy: async (bindings: Record<string, string>) => {
      await mf.dispose();
      Object.assign(env, bindings);
      mf = start();
      await mf.ready;
    },
    visit: (origin: string, path: string, body?: unknown) =>
      mf.dispatchFetch(origin + path, {
        method: body ? "POST" : "GET",
        redirect: "manual",
        headers: { "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
      }),
    fake,
    dispatch,
    finishTab: (fields: Record<string, string>, origin: string) =>
      mf.dispatchFetch(publicOrigin + "/oauth/finish", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: origin },
        body: new URLSearchParams(fields).toString(),
      }),
    begin,
    browser,
    connect,
    handoff,
    issue,
    dispose: () => mf.dispose(),
    url: () => mf.ready,
    restart: async () => {
      await mf.dispose();
      mf = start();
      await mf.ready;
    },
  };
}
