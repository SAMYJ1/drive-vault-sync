import type { Resolution } from "./conflicts";
import { mime, MAX_TEXT, type Content } from "./content";
export const MAX_SIZE = MAX_TEXT;
export const MAX_FILES = 3000;
export const LOGIN_ACTION = "drive-vault-sync";
export type Entry = { id: string; path: string; version: string; hash: string };
export type Library = { id: string; name: string };
export type Device = { id: string; name: string; expires: number; current: boolean };
export type Mutation = {
  opId: string;
  path: string;
  content: Content;
  base: Entry | null;
  conflictOf?: string;
};
export type Action =
  | { kind: "libraries" }
  | { kind: "createLibrary"; name: string; opId: string }
  | { kind: "list"; library: string; includeAttachments?: boolean; center?: boolean }
  | { kind: "history"; library: string; cursor?: string; query?: string }
  | { kind: "preview"; library: string; snapshot: string }
  | { kind: "restore"; library: string; snapshot: string; opId: string }
  | { kind: "resolve"; library: string; resolution: Resolution }
  | { kind: "read"; library: string; entry: Entry }
  | { kind: "write"; library: string; change: Mutation }
  | { kind: "devices" }
  | { kind: "renameDevice"; name: string }
  | { kind: "revoke"; device: string }
  | { kind: "disconnect" };
export type Link = { device: string; secret: string; account: string; email: string };
export class SyncError extends Error {
  constructor(
    public code: string,
    public status = 400,
  ) {
    super(code);
  }
}
export function ensure(ok: unknown, code = "invalid_input", status = 400): asserts ok {
  if (!ok) throw new SyncError(code, status);
}
export const encoder = new TextEncoder();
export function safeSegment(x: unknown): x is string {
  return (
    typeof x === "string" &&
    x.length > 0 &&
    !x.startsWith(".") &&
    x.trim() === x &&
    !x.endsWith(".") &&
    !/[\/:*?"<>|\u0000-\u001f\u007f]/u.test(x) &&
    !x.includes("\\") &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(x) &&
    encoder.encode(x).length <= 245
  );
}
export function safePath(p: unknown): p is string {
  if (typeof p !== "string" || !mime(p) || encoder.encode(p).length > 900) return false;
  const parts = p.split("/");
  return parts.length <= 16 && parts.every(safeSegment) && parts[0].toLowerCase() !== "_local";
}
export function key(p: string) {
  return p.normalize("NFC").toLowerCase();
}
export function validID(s: unknown): s is string {
  return typeof s === "string" && /^[a-zA-Z0-9_-]{6,180}$/.test(s);
}
export function validEntry(x: Entry | undefined): x is Entry {
  return (
    !!x &&
    validID(x.id) &&
    safePath(x.path) &&
    typeof x.version === "string" &&
    /^\d{1,24}$/.test(x.version) &&
    typeof x.hash === "string" &&
    /^[a-f0-9]{64}$/.test(x.hash)
  );
}
export function b64(bytes: Uint8Array) {
  let s = "";
  for (const c of bytes) s += String.fromCharCode(c);
  return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
export const randomId = () => b64(crypto.getRandomValues(new Uint8Array(32)));
export async function digest(s: Content) {
  return new Uint8Array(
    await crypto.subtle.digest("SHA-256", typeof s === "string" ? encoder.encode(s) : s),
  );
}
export async function challenge(s: string) {
  return b64(await digest(s));
}
export async function hash(s: Content) {
  return Array.from(await digest(s), (b) => b.toString(16).padStart(2, "0")).join("");
}
