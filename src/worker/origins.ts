/** Only use origins pinned by the deployer. Never accept redirect_uri from a caller. */
export interface Sites {
  APP_ORIGIN: string;
  ADDITIONAL_ORIGINS?: string;
  OAUTH_CALLBACK_PATH?: string;
}
export function callbackPath(s: Sites): string {
  const path = s.OAUTH_CALLBACK_PATH ?? "/oauth/callback";
  if (
    !/^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(path) ||
    path.length > 180 ||
    /^\/(?:health|privacy|v1|mcp|oauth\/(?:start|finish|authorize|token|register))(?:\/|$)/.test(path)
  )
    return "";
  return path;
}
export function approvedOrigins(s: Sites): string[] {
  if (!s.APP_ORIGIN || !callbackPath(s)) return [];
  const origins = [s.APP_ORIGIN, ...(s.ADDITIONAL_ORIGINS?.split(",") ?? [])].map((x) =>
    x.trim().replace(/\/$/, ""),
  );
  if (origins.length > 10) return [];
  try {
    for (const origin of origins) {
      const u = new URL(origin);
      const local = u.hostname === "127.0.0.1" && u.protocol === "http:";
      if (!origin || origin !== u.origin || (!local && u.protocol !== "https:") || u.hostname.includes("*"))
        return [];
    }
  } catch {
    return [];
  }
  return origins;
}
export function boundCallback(s: Sites, origin: string): string | undefined {
  return approvedOrigins(s).includes(origin) ? origin + callbackPath(s) : undefined;
}
