import type { Entry } from "./protocol";
export type ConflictPair = { main: Entry; variant: Entry; device?: string; legacy?: boolean };
export type Choice = "main" | "variant" | "both" | "merge" | "auto";
export type Resolution = { opId: string; main: Entry; variant: Entry; choice: Choice; text?: string };
export type Outcome = { main: Entry; variant: Entry; choice: Choice; at: number };
export type Retired = { id: string; path: string; hash: string };
export type Listing = { entries: Entry[]; conflicts: ConflictPair[]; retired: Retired[]; protocol: number };
export type ArchiveReason = "edit" | "auto" | "resolve" | "trash" | "rename";
export type Snapshot = {
  id: string;
  path: string;
  hash: string;
  createdAt: number;
  expiresAt: number;
  reason: ArchiveReason;
  side: "main" | "variant";
};
export const WINDOW_MS = 30 * 86400000;

export function sibling(path: string, label: string) {
  const dot = path.lastIndexOf(".");
  const dir = path.slice(0, path.lastIndexOf("/") + 1);
  const suffix = " (" + label + ")" + path.slice(dot);
  const chars = [...path.slice(dir.length, dot)];
  const enc = new TextEncoder();
  while (
    chars.length &&
    (enc.encode(chars.join("") + suffix).length > 240 ||
      enc.encode(dir + chars.join("") + suffix).length > 900)
  )
    chars.pop();
  return dir + chars.join("") + suffix;
}
export function originalPath(copy: string) {
  return copy.replace(/ \(冲突 [0-9a-f]{12}\)(\.[^./]+)$/iu, "$1");
}
