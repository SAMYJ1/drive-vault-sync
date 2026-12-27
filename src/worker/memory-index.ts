import { key, ensure, type Entry, type Library } from "../shared/protocol";
import { seal, unseal } from "./google";
import type { Drive, Store } from "./drive";
import { revision, address } from "./notes";
import { sensitive, sourceContext } from "./memory";
export type Area = "all" | "project" | "video" | "knowledge";
type Document = { terms: string[]; date: string };
type SecretBag = { id: string; hash: string; encrypted: string };
const groups = [
  ["bug", "错误", "故障", "报错", "排错", "缺陷", "修复", "调试", "debug", "fix"],
  ["灵感", "想法", "创意", "idea"],
  ["选题", "策划", "选材", "topic"],
  ["进展", "进度", "进程", "推进", "progress"],
  ["验证", "测试", "回归", "验收", "test"],
  ["决定", "决策", "选型", "取舍", "decision"],
  ["登录", "授权", "鉴权", "oauth", "认证"],
  ["召回", "检索", "查找", "搜索", "search"],
  ["影片", "视频", "成片", "短片", "video"],
  ["手机", "iphone", "ios"],
  ["mac", "macos", "电脑"],
  ["同步", "sync"],
  ["图片", "插图", "配图", "图像", "image"],
  ["需求", "反馈", "要求", "request"],
];
const filler =
  /之前|上次|那个|我们|现在|帮我|一下|什么|怎么|如何|为什么|哪个|哪些|关于|相关|回忆|查一下|我想|记得|近期|然后|以及|最近|这个/g;
const norm = (s: string) => s.normalize("NFKC").toLowerCase();
export function tokens(text: string) {
  const found = new Set<string>();
  for (const [word] of norm(text).matchAll(/[\p{Script=Han}]+|[\p{L}\p{N}]+/gu)) {
    if (/[\p{Script=Han}]/u.test(word)) {
      const a = Array.from(word);
      for (let i = 0; i < a.length - 1 && found.size < 3500; i++) found.add(a[i] + a[i + 1]);
    } else if (word.length >= 2 && word.length <= 64) found.add(word);
    if (found.size >= 3500) break;
  }
  return found;
}
function describe(text: string): Document {
  const body = text.length > 52000 ? text.slice(0, 18000) + "\n" + text.slice(-34000) : text;
  const date =
    Array.from(
      body.matchAll(/^(?:##\s+|updated:\s*["']?|created:\s*["']?)(20\d\d-\d\d-\d\d)/gm),
      (m) => m[1],
    )
      .sort()
      .pop() ?? "";
  return { terms: [...tokens(body)].sort(), date };
}
const queryParts = (s: string) => {
  const clean = norm(s).replace(filler, " ");
  const words = tokens(clean);
  const synonyms = new Set<string>();
  for (const group of groups)
    if (group.some((t) => words.has(t))) for (const term of group) if (!words.has(term)) synonyms.add(term);
  return { words, synonyms };
};
const areaOf = (path: string): Area =>
  path.startsWith("30 Projects/") || path.startsWith("15 Manual/Projects/")
    ? "project"
    : path.startsWith("40 Videos/")
      ? "video"
      : "knowledge";
const boost = (p: string) =>
  /^(30 Projects|40 Videos)\//.test(p)
    ? 1.35
    : p.startsWith("20 Wiki/")
      ? 1.1
      : /^00 System\/(Templates|Reports|Automation)/.test(p)
        ? 0.28
        : /^(?:10 Raw\/|AGENTS\.md|CLAUDE\.md|README\.md)/.test(p)
          ? 0.68
          : 1;
function snippet(text: string, q: ReturnType<typeof queryParts>) {
  const lines = text.split(/\r?\n/);
  let heading = "",
    best = "",
    score = -1;
  const cleanHeading = (h: string) => h.replace(/^#+\s+/, "").slice(0, 105);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith("<!--") || sensitive(line)) continue;
    if (/^#{1,3} /.test(line)) heading = sensitive(line) ? "" : cleanHeading(line);
    const s = norm(line);
    let hits = 0,
      position = Infinity;
    for (const word of q.words) {
      const at = s.indexOf(word);
      if (at >= 0) {
        position = Math.min(position, at);
        hits += 4;
      }
    }
    for (const w of q.synonyms) if (s.includes(w)) hits += 0.3;
    if (/^## /.test(line)) hits += 0.5;
    if (hits < score || (hits === score && hits === 0)) continue;
    score = hits;
    const start = Number.isFinite(position) ? Math.max(0, position - 85) : 0;
    best = [heading && !line.startsWith("#") ? heading : "", line.slice(start, start + 245)]
      .filter(Boolean)
      .join(" · ");
    for (let next = i + 1; next < Math.min(i + 6, lines.length) && best.length < 320; next++) {
      const candidate = lines[next].trim();
      if (candidate.startsWith("#")) break;
      if (candidate && !candidate.startsWith("<!--") && !sensitive(candidate))
        best += " " + candidate.slice(0, 180);
    }
  }
  return best.slice(0, 460);
}

// The durable cache contains encrypted, sorted terms only, never note text,
// excerpts, embeddings, prompts or credentials. Only live matching hashes count.
export class RecallIndex {
  constructor(
    private store: Store,
    private secret: string,
    private vaultID: string,
  ) {}
  private get prefix() {
    return "terms:v1:" + this.vaultID + ":";
  }
  async learn(root: string, entry: Entry, content: string | ArrayBuffer) {
    if (root !== this.vaultID || typeof content !== "string") return;
    const k = this.prefix + entry.id;
    try {
      if (this.store.get<SecretBag>(k)?.hash === entry.hash) return;
      const encrypted = await seal(this.secret, JSON.stringify(describe(content)), k + ":" + entry.hash);
      this.store.set(k, { id: entry.id, hash: entry.hash, encrypted }, Date.now() + 180 * 86400000);
    } catch {
      /* A cache miss must not fail an acknowledged write. */
    }
  }
  forget(root: string, id: string) {
    if (root === this.vaultID) this.store.del(this.prefix + id);
  }
  async recall(
    drive: Drive,
    root: Library,
    input: { query: string; project?: string; area?: Area; limit?: number; warm_only?: boolean },
  ) {
    ensure(root.id === this.vaultID, "library_unavailable");
    const { entries, blocked } = await drive.noteIndex(root);
    const area = input.area ?? "all",
      project = norm(input.project?.trim() ?? "");
    const q = queryParts(input.query);
    ensure(!sensitive(input.query) && (!input.project || !sensitive(input.project)), "sensitive_input");
    const docs = new Map<string, Document>(),
      misses: Entry[] = [];
    const ids = new Map(entries.map((r) => [r.id, r]));
    const bags = this.store.scan<SecretBag>(this.prefix);
    for (const bag of bags) {
      const e = ids.get(bag.id);
      if (!e) {
        this.forget(root.id, bag.id);
        continue;
      }
      if (e.hash !== bag.hash) continue;
      if (input.warm_only) {
        docs.set(e.id, { terms: [], date: "" });
        continue;
      }
      try {
        const raw = await unseal(this.secret, bag.encrypted, this.prefix + e.id + ":" + e.hash);
        docs.set(e.id, JSON.parse(raw));
      } catch {
        this.forget(root.id, e.id);
      }
    }
    for (const e of entries) if (!docs.has(e.id)) misses.push(e);
    const live = new Map<string, string>();
    let remaining = input.warm_only ? 31 : 12;
    for (const e of misses) {
      const cost = 2 + e.path.split("/").length;
      if (cost > remaining && live.size) break;
      const content = await drive.readNote(root, e);
      docs.set(e.id, describe(content));
      live.set(e.id, content);
      remaining -= cost;
    }
    const stats = { indexed: docs.size, total: entries.length, partial: docs.size < entries.length };
    if (input.warm_only) return { ...stats, results: [] };
    const candidates = entries.filter((e) => area === "all" || areaOf(e.path) === area);
    const weighted = candidates.map((e) => {
      const terms = new Set(docs.get(e.id)?.terms ?? []);
      const title = tokens(e.path);
      const inProject = project && norm(e.path).split("/").includes(project);
      const hits = new Map<string, number>();
      for (const term of q.words)
        if (terms.has(term) || title.has(term)) hits.set(term, title.has(term) ? 3 : 1);
      const fuzzy = [...q.synonyms].filter((w) => terms.has(w) || title.has(w)).length;
      return { e, hits, fuzzy, inProject, date: docs.get(e.id)?.date ?? "" };
    });
    const weights = new Map<string, number>();
    for (const t of q.words)
      weights.set(
        t,
        1 + Math.log((1 + candidates.length) / (1 + weighted.filter((c) => c.hits.has(t)).length)),
      );
    const sorted = weighted
      .map((c) => {
        let score =
          [...c.hits].reduce((s, [k, v]) => s + v * (weights.get(k) ?? 1), 0) + Math.min(c.fuzzy, 3) * 0.65;
        if (!q.words.size) score = 1;
        if (c.inProject) score = score * 3 + (!q.words.size ? 6 : 0);
        if (score && c.date) {
          const days = (Date.now() - Date.parse(c.date)) / 86400000;
          if (days >= 0 && days < 120) score *= 1 + 0.35 * (1 - days / 120);
        }
        return { ...c, score: score * boost(c.e.path) };
      })
      .filter((c) => c.score > 0 && (!project || q.words.size || c.inProject))
      .sort(
        (a, b) =>
          b.score - a.score || b.date.localeCompare(a.date) || a.e.path.localeCompare(b.e.path, "en"),
      );
    const results = [];
    let available = 28;
    for (const c of sorted) {
      const e = c.e,
        cost = live.has(e.id) ? 0 : 2 + e.path.split("/").length;
      if (cost > available && results.length) break;
      available -= cost;
      const text = live.get(e.id) ?? (await drive.readNote(root, e));
      results.push({
        ...sourceContext(e.path, text),
        path: e.path,
        id: e.path,
        area: areaOf(e.path),
        revision: await revision(e),
        conflict: blocked.has(e.id),
        excerpt: snippet(text, q),
        url: address(e),
      });
      if (results.length >= (input.limit ?? 4)) break;
    }
    return { ...stats, results };
  }
}
