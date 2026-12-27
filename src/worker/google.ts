import { createRemoteJWKSet, jwtVerify } from "jose";
import { SyncError, ensure, b64, encoder, hash, challenge } from "../shared/protocol";

import { approvedOrigins, type Sites } from "./origins";
export interface Secrets extends Sites {
  ALLOWED_SUB_SHA256?: string;
  GRANT_REVISION?: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  ALLOWED_EMAIL: string;
  WRAP_KEY: string;
}
export const scope = "https://www.googleapis.com/auth/drive.file";
const issuer = "https://accounts.google.com";
const jwks = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"));
const raw = (s: string) =>
  Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
const keyOf = (secret: string) =>
  crypto.subtle.importKey("raw", raw(secret), "AES-GCM", false, ["encrypt", "decrypt"]);
export async function seal(secret: string, data: string, purpose: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const out = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(purpose) },
    await keyOf(secret),
    encoder.encode(data),
  );
  return b64(iv) + "." + b64(new Uint8Array(out));
}
export async function unseal(secret: string, record: string, purpose: string) {
  const [iv, cipher] = record.split(".");
  const out = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: raw(iv), additionalData: encoder.encode(purpose) },
    await keyOf(secret),
    raw(cipher),
  );
  return new TextDecoder().decode(out);
}
export function configured(s: Secrets) {
  return Boolean(
    approvedOrigins(s).length &&
      (!s.ALLOWED_SUB_SHA256 || /^[0-9a-f]{64}$/.test(s.ALLOWED_SUB_SHA256)) &&
      s.GOOGLE_CLIENT_ID &&
      s.GOOGLE_CLIENT_SECRET &&
      s.ALLOWED_EMAIL &&
      s.WRAP_KEY?.length >= 43,
  );
}
export type Grant = { sub: string; email: string; refresh?: string; expiresAt?: number };
type Tokens = {
  scope?: string;
  access_token?: string;
  id_token?: string;
  refresh_token?: string;
  expires_in?: number;
  refresh_token_expires_in?: number;
  error?: string;
};
export async function googleLink(
  env: Secrets,
  state: string,
  nonce: string,
  pkce: string,
  consent: boolean,
  redirectUri: string,
  identityOnly = false,
) {
  const params = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri,
    scope: identityOnly ? "openid email" : "openid email " + scope,
    response_type: "code",
    access_type: identityOnly ? "online" : "offline",
    state,
    nonce,
    code_challenge: await challenge(pkce),
    code_challenge_method: "S256",
    prompt: consent ? "consent select_account" : "select_account",
  });
  return issuer + "/o/oauth2/v2/auth?" + params;
}
async function tokens(env: Secrets, fields: Record<string, string>) {
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(15000),
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      ...fields,
    }),
  });
  const data = (await response.json()) as Tokens;
  if (data.error === "invalid_grant") throw new SyncError("reauthorize", 401);
  ensure(response.ok && data.access_token, "google_token_error", 502);
  return data;
}
export async function redeemGoogle(
  env: Secrets,
  code: string,
  nonce: string,
  pkce: string,
  redirectUri: string,
  identityOnly = false,
): Promise<Grant> {
  const data = await tokens(env, {
    grant_type: "authorization_code",
    code,
    code_verifier: pkce,
    redirect_uri: redirectUri,
  });
  ensure(
    (identityOnly || data.scope?.split(/\s+/).includes(scope)) && data.id_token,
    "drive_permission_required",
    403,
  );
  const { payload } = await jwtVerify(data.id_token, jwks, {
    algorithms: ["RS256"],
    issuer: [issuer, "accounts.google.com"],
    audience: env.GOOGLE_CLIENT_ID,
    requiredClaims: ["sub", "exp", "iat", "email", "nonce"],
  });
  ensure(
    payload.nonce === nonce &&
      payload.email_verified === true &&
      typeof payload.email === "string" &&
      payload.sub,
    "identity_invalid",
    403,
  );
  const email = payload.email.toLowerCase();
  ensure(email === env.ALLOWED_EMAIL.trim().toLowerCase(), "account_denied", 403);
  if (env.ALLOWED_SUB_SHA256)
    ensure(safeEqual(await hash(payload.sub), env.ALLOWED_SUB_SHA256), "account_denied", 403);
  return {
    email,
    sub: payload.sub,
    refresh: identityOnly ? undefined : data.refresh_token,
    expiresAt: data.refresh_token_expires_in
      ? Date.now() + data.refresh_token_expires_in * 1000
      : undefined,
  };
}
export async function refreshGoogle(env: Secrets, refresh: string) {
  const t = await tokens(env, { grant_type: "refresh_token", refresh_token: refresh });
  if (t.scope) ensure(t.scope.split(/\s+/).includes(scope), "reauthorize", 401);
  return {
    access: t.access_token!,
    until: Date.now() + 1000 * ((t.expires_in ?? 3600) - 90),
    replacement: t.refresh_token,
  };
}
export async function revokeGoogle(refresh: string) {
  const r = await fetch("https://oauth2.googleapis.com/revoke", {
    method: "POST",
    body: new URLSearchParams({ token: refresh }),
    redirect: "manual",
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok && !(r.status === 400 && ((await r.json()) as Tokens).error === "invalid_token"))
    throw new SyncError("revoke_failed", 502);
}
export function parseCookie(request: Request, name: string) {
  return (request.headers.get("cookie") || "")
    .split(";")
    .map((x) => x.trim())
    .find((x) => x.startsWith(name + "="))
    ?.slice(name.length + 1);
}
export function safeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
