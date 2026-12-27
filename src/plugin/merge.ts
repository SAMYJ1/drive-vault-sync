import { diffArrays } from "diff";
import { MAX_TEXT, sizeOf } from "../shared/content";

type Hunk = { start: number; end: number; lines: string[] };
// Offsets always refer to the last byte-verified common version, never wall clock time.
function changes(base: string[], side: string[]): Hunk[] | null {
  const chunks = diffArrays(base, side, { maxEditLength: 1800, timeout: 80 });
  if (!chunks) return null;
  const edits: Hunk[] = [];
  let cursor = 0,
    active: Hunk | undefined;
  for (const chunk of chunks) {
    if (!chunk.added && !chunk.removed) {
      cursor += chunk.value.length;
      active = undefined;
      continue;
    }
    if (!active) {
      active = { start: cursor, end: cursor, lines: [] };
      edits.push(active);
    }
    if (chunk.removed) {
      cursor += chunk.value.length;
      active.end = cursor;
    } else active.lines.push(...chunk.value);
  }
  return edits;
}
export function mergeMarkdown(base: string, local: string, cloud: string): string | null {
  if (local === cloud || base === cloud) return local;
  if (base === local) return cloud;
  const versions = [base, local, cloud];
  if (versions.some((s) => s.includes("\0") || sizeOf(s) > MAX_TEXT)) return null;
  // A full erase and an append can look disjoint because the final newline
  // survives. A person should decide whether the file was meant to be empty.
  if (base.trim() && (!local.trim() || !cloud.trim())) return null;
  const [original, a, b] = versions.map((s) => s.split("\n"));
  if (Math.max(original.length, a.length, b.length) > 30000) return null;
  const left = changes(original, a),
    right = changes(original, b);
  if (!left || !right) return null;
  // Repeated lines can give the same deletion more than one valid offset.
  // Only block the merge when the other editor touches an ambiguous occurrence.
  function uncertain(deletions: Hunk[], other: Hunk[]) {
    for (const h of deletions) {
      const n = h.end - h.start;
      if (!n || h.lines.length) continue;
      let lo = h.start,
        hi = h.end;
      while (lo > 0 && original[lo - 1] === original[lo + n - 1]) lo--;
      while (hi < original.length && original[hi] === original[hi - n]) hi++;
      if (
        (lo !== h.start || hi !== h.end) &&
        other.some(
          (x) =>
            x.start < hi &&
            (x.end > lo || (x.start === lo && x.end === lo)) &&
            !(x.start === h.start && x.end === h.end && !x.lines.length),
        )
      )
        return true;
    }
    return false;
  }
  if (uncertain(left, right) || uncertain(right, left)) return null;
  const sorted = [...left, ...right].sort((x, y) => x.start - y.start || x.end - y.end);
  const lines: string[] = [];
  let cursor = 0,
    prev: Hunk | undefined;
  for (const h of sorted) {
    if (prev && h.start === prev.start && h.end === prev.end) {
      if (h.lines.length === prev.lines.length && h.lines.every((x, i) => x === prev!.lines[i])) continue;
      return null;
    }
    if (h.start < cursor) return null;
    lines.push(...original.slice(cursor, h.start), ...h.lines);
    cursor = h.end;
    prev = h;
  }
  lines.push(...original.slice(cursor));
  const result = lines.join("\n");
  return sizeOf(result) <= MAX_TEXT ? result : null;
}
