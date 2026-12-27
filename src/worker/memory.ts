import { ensure, hash, safeSegment, safePath } from "../shared/protocol";
import type { Notes } from "./notes";

export const kinds = ["progress", "bug", "decision", "idea", "request", "verification", "video"] as const;
const labels = {
  progress: "进度",
  bug: "修复",
  decision: "决策",
  idea: "灵感",
  request: "需求",
  verification: "验证",
  video: "视频",
};
export type MemoryInput = {
  project: string;
  kind: (typeof kinds)[number];
  date: string;
  title: string;
  summary: string;
  verification?: string;
  next?: string;
  source?: string;
  stage?: string;
};
export function sensitive(value: string) {
  return /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|[\w.+-]+:\/\/[^/\s]+:[^/\s]+@|\b(?:sk-|gh[pousr]_|github_pat_|ya29\.|xox[baprs]-|GOCSPX-|AKIA|AIza)[\w.-]{12,}|\bbearer\s+[a-z\d+_.=-]{6,}|\b(?:api[_ -]?key|authorization|client[_ -]?secret|access[_ -]?token|refresh[_ -]?token|password|passwd|cookie|token|secret|signature|sig)\s*[:=]\s*\S+|(?:密码|密钥|私钥|口令|验证码)\s*[：:=]\s*\S+|^\s*(?:system|user|assistant|developer|tool|用户|助手)\s*[：:]|"(?:role|messages|tool_calls)"\s*:|\beyJ[a-z0-9_-]{12,}\.[a-z0-9_-]{6,}\.)/imu.test(
    value,
  );
}
/** Derived from the current note. These fields never confer trust. */
export function sourceContext(path: string, body: string) {
  const front = body.slice(0, 12000).match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1] ?? "";
  const guide = /^origin:\s*["']?migration_guide["']?\s*$/m.test(front);
  const refs = front.match(/^source_refs:[^\n]*(?:\n[ \t]+-[^\n]*)*/m)?.[0] ?? "";
  const source_refs = Array.from(refs.matchAll(/\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]/g), (m) => m[1].trim())
    .filter((p) => safePath(p.toLowerCase().endsWith(".md") ? p : p + ".md") && !sensitive(p))
    .slice(0, 6);
  const source_kind = guide
    ? "migration_guide"
    : path.startsWith("10 Raw/")
      ? "raw"
      : path.startsWith("15 Manual/")
        ? "manual"
        : path.startsWith("20 Wiki/")
          ? "wiki"
          : path.startsWith("30 Projects/")
            ? "project_log"
            : path.startsWith("40 Videos/")
              ? "video"
              : path.startsWith("00 System/")
                ? "system"
                : "note";
  return {
    source_kind,
    needs_review: guide || /^review_state:\s*["']?needs_review["']?\s*$/m.test(front),
    source_refs,
  };
}
const plain = (s: string) => s.trim().replace(/\s+/g, " ");
export async function renderEvent(input: MemoryInput) {
  const { date, kind } = input;
  const project = plain(input.project).normalize("NFC");
  const title = plain(input.title).normalize("NFC");
  const stage = input.stage ? plain(input.stage) : "";
  const summary = plain(input.summary);
  ensure(
    Object.values(input).every((v) => !v || !sensitive(v)),
    "sensitive_input",
  );
  ensure(
    project && title && summary && safeSegment(project) && project.length <= 80 && !/[[\]#^]/.test(project),
    "invalid_project",
  );
  ensure(
    /^\d{4}-\d{2}-\d{2}$/.test(date) &&
      !Number.isNaN(Date.parse(date)) &&
      new Date(date).toISOString().startsWith(date),
    "invalid_date",
  );
  const video = kind === "video";
  ensure(!video || (safeSegment(title + ".md") && !/[[\]#^]/.test(title)), "invalid_title");
  const path = video
    ? "40 Videos/" + project + "/" + title + ".md"
    : "30 Projects/" + project + "/" + date.slice(0, 7) + " 开发记录.md";
  const lines = ["- " + summary];
  if (input.verification?.trim()) lines.push("- 验证 · " + plain(input.verification));
  if (input.next?.trim()) lines.push("- 下一步 · " + plain(input.next));
  if (input.source?.trim()) lines.push("- 依据 · " + plain(input.source));
  const heading = "## " + date + " · " + (video ? stage || "选题" : labels[kind] + " · " + title);
  const mark = await hash(JSON.stringify([path, heading, lines]));
  const tag = "<!-- dvs-memory:" + mark.slice(0, 24) + " -->";
  const body = [heading, "", ...lines, "", tag, ""].join("\n");
  const meta = video
    ? ["type: video", "title: " + JSON.stringify(title), "created: " + JSON.stringify(date), "tags: [视频]"]
    : ["type: project_log", "month: " + JSON.stringify(date.slice(0, 7)), "tags: [开发记录]"];
  const header = [
    "---",
    ...meta,
    "project: " + JSON.stringify(project),
    "---",
    "",
    "# " + (video ? title : project + " · " + date.slice(0, 7)),
    "",
  ].join("\n");
  return { path, body, header, mark, tag };
}
export async function record(notes: Notes, input: MemoryInput) {
  const { path, body, header, tag, mark } = await renderEvent(input);
  const now = await notes.current(path);
  if (now?.conflict) ensure(false, "open_conflict", 409);
  if (now?.text.includes(tag)) return { path, revision: now.revision, duplicate: true };
  // A replay after a committed upload is detected via the marker in the file.
  // The normal note journal also guards uncertain network responses.
  const operation_id = "memory-" + mark + "-" + (now?.revision.slice(0, 16) ?? "new");
  const result = now
    ? await notes.change({
        kind: "append",
        text: (now.text.endsWith("\n") ? "\n" : "\n\n") + body,
        path,
        expected_revision: now.revision,
        operation_id,
      })
    : await notes.change({ kind: "create", path, text: header + "\n" + body, operation_id });
  return { ...result, duplicate: false };
}
