import { metaHeader, packet } from "../shared/binary";
import { isNote, type Content } from "../shared/content";
import { requestUrl } from "obsidian";
import {
  SyncError,
  ensure,
  randomId,
  challenge,
  type Action,
  type Link,
  type Library,
  type Entry,
  type Mutation,
} from "../shared/protocol";

export function checkOrigin(s: string) {
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new SyncError("invalid_origin");
  }
  const local = u.hostname === "127.0.0.1" && u.protocol === "http:";
  ensure(
    (local || u.protocol === "https:") &&
      !u.username &&
      !u.password &&
      u.pathname === "/" &&
      !u.hash &&
      !u.search,
    "invalid_origin",
  );
  return u.origin;
}
export class Client {
  private session?: { access: string; until: number };
  private opening?: Promise<void>;
  constructor(
    readonly origin: string,
    public identity?: Link,
  ) {
    checkOrigin(origin);
  }
  private async send<T>(path: string, data: unknown, token?: string): Promise<T> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const upload = path === "/v1/sync" ? packet(data as Action) : undefined;
    const download =
      path === "/v1/sync" &&
      (data as Action).kind === "read" &&
      !isNote((data as { entry: Entry }).entry.path);
    if (upload) {
      headers[metaHeader] = upload.header;
      headers["Content-Type"] = "application/octet-stream";
    }
    if (token) headers.Authorization = "Bearer " + token;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        requestUrl({
          url: this.origin + path,
          method: "POST",
          headers,
          body: upload ? upload.body : JSON.stringify(data),
          throw: false,
        }),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(
            () => reject(new SyncError("timeout", 503)),
            upload || download ? 180000 : 55000,
          );
        }),
      ]);
      if (result.status < 200 || result.status >= 300) {
        let code = "http_" + result.status;
        try {
          if (typeof result.json?.error === "string" && /^[a-z0-9_]{1,50}$/.test(result.json.error))
            code = result.json.error;
        } catch {}
        throw new SyncError(code, result.status);
      }
      if (download) {
        ensure(
          Object.entries(result.headers).some(
            ([k, v]) => k.toLowerCase() === "content-type" && v.startsWith("application/octet-stream"),
          ),
          "invalid_receipt",
          503,
        );
        return { content: result.arrayBuffer } as T;
      }
      return result.json as T;
    } catch (e) {
      if (e instanceof SyncError) throw e;
      throw new SyncError("network", 503);
    } finally {
      clearTimeout(timeout);
    }
  }
  async begin(deviceName: string, vault: string, renewGrant = false) {
    const verifier = randomId();
    const data = await this.send<{ tx: string; until: number }>("/v1/login", {
      challenge: await challenge(verifier),
      deviceName,
      vault,
      renewGrant,
    });
    ensure(/^[\w-]{43}$/.test(data.tx), "login_expired");
    return { ...data, verifier, origin: this.origin };
  }
  async exchange(tx: string, ticket: string, verifier: string) {
    return this.send<Link>("/v1/exchange", { tx, ticket, verifier });
  }
  private async renew() {
    const me = this.identity;
    ensure(me, "login_required", 401);
    const data = await this.send<{ access: string; until: number; account: string }>(
      "/v1/session",
      {},
      me.device + "." + me.secret,
    );
    ensure(data.account === me.account, "wrong_account", 403);
    this.session = data;
  }
  async api<T>(action: Action): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!this.session || this.session.until <= Date.now() + 15000) {
        if (!this.opening) this.opening = this.renew().finally(() => (this.opening = undefined));
        await this.opening;
      }
      try {
        return await this.send<T>("/v1/sync", action, this.identity!.device + "." + this.session!.access);
      } catch (e) {
        if (
          e instanceof SyncError &&
          (e.code === "session_expired" || e.code === "google_access_expired") &&
          !attempt
        ) {
          this.session = undefined;
          continue;
        }
        throw e;
      }
    }
    throw new SyncError("login_required", 401);
  }
  remote(root: Library, includeAttachments = true) {
    return {
      list: async () =>
        (await this.api<{ entries: Entry[] }>({ kind: "list", library: root.id, includeAttachments }))
          .entries,
      read: async (entry: Entry) =>
        (await this.api<{ content: Content }>({ kind: "read", library: root.id, entry })).content,
      write: async (change: Mutation) =>
        (await this.api<{ entry: Entry }>({ kind: "write", library: root.id, change })).entry,
    };
  }
}
