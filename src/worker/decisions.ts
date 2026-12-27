import { compatible, isNote, sizeOf, MAX_TEXT, type Content } from "../shared/content";
import {
  originalPath,
  type ConflictPair,
  type Listing,
  type Outcome,
  type Resolution,
  type Retired,
} from "../shared/conflicts";
import {
  ensure,
  hash,
  key,
  validEntry,
  validID,
  type Entry,
  type Mutation,
  SyncError,
} from "../shared/protocol";
import type { Store, Tree } from "./drive";
import type { Recovery } from "./recovery";
type Close = { at: number; variant: Retired; both: boolean; receipt: string };
export type Actions = {
  tree: () => Promise<Tree>;
  head: (entry: Entry) => Promise<void>;
  read: (e: Entry) => Promise<Content>;
  write: (change: Mutation) => Promise<Entry>;
  retire: (variant: Entry) => Promise<void>;
};
const same = (a: Entry, b: Entry) => a.id === b.id && a.path === b.path && a.hash === b.hash;
export class Decisions {
  constructor(
    private root: string,
    private store: Store,
    private history: Recovery,
    private api: Actions,
  ) {}
  private closed(id: string) {
    return "closed:" + this.root + ":" + id;
  }
  private pending(id: string) {
    return "retiring:" + this.root + ":" + id;
  }
  private async clean(entry: Entry) {
    try {
      await this.api.retire(entry);
      this.store.del(this.pending(entry.id));
    } catch (e) {
      // An outside change after resolution invalidates permission to move this file.
      if (e instanceof SyncError && e.code === "variant_changed") {
        this.store.del(this.pending(entry.id));
        this.store.del(this.closed(entry.id));
        throw e;
      }
      // A confirmed decision remains authoritative during an interrupted cleanup.
    }
  }
  private async settle() {
    for (const item of this.store.scan<Entry>("retiring:" + this.root + ":").slice(0, 4))
      await this.clean(item);
  }
  // Reuse the exact-ID retirement ledger so a sleeping client cannot recreate
  // a removed file, and can rescue any edits made while it was offline.
  async remove(entry: Entry, receipt: string) {
    const prev = this.store.get<Close>(this.closed(entry.id));
    if (prev && !prev.both) ensure(prev.receipt === receipt, "already_resolved", 409);
    else {
      await this.api.head(entry);
      await this.history.save(this.root, entry, receipt, "trash", "main");
      await this.api.head(entry);
      this.store.transaction(() => {
        this.store.set(this.closed(entry.id), {
          at: Date.now(),
          variant: { id: entry.id, path: entry.path, hash: entry.hash },
          both: false,
          receipt,
        });
        this.store.set(this.pending(entry.id), entry);
      });
    }
    if (this.store.get(this.pending(entry.id))) await this.clean(entry);
    ensure(!this.store.get(this.pending(entry.id)), "trash_pending", 503);
    const keyForName = "recent:path:" + this.root + ":" + key(entry.path);
    if (this.store.get<string>(keyForName) === entry.id) this.store.del(keyForName);
  }
  async view(includeAttachments: boolean, settle = true): Promise<Listing> {
    if (settle) await this.settle();
    const tree = await this.api.tree();
    const index = new Map(tree.entries.map((e) => [e.id, e]));
    const closed = this.store.scan<Close>("closed:" + this.root + ":");
    const ignored = new Set<string>(),
      retired: Retired[] = [];
    for (const row of closed) {
      const file = index.get(row.variant.id);
      if (row.both) {
        ignored.add(row.variant.id);
        continue;
      }
      if (file && (file.hash !== row.variant.hash || file.path !== row.variant.path))
        throw new SyncError("variant_changed", 409);
      if (includeAttachments || isNote(row.variant.path)) retired.push(row.variant);
    }
    const deleted = new Set(retired.map((e) => e.id));
    const entries = tree.entries.filter(
      (e) => (includeAttachments || isNote(e.path)) && !deleted.has(e.id),
    );
    const byPath = new Map(entries.map((e) => [key(e.path), e]));
    const conflicts: ConflictPair[] = [];
    for (const variant of entries) {
      if (ignored.has(variant.id)) continue;
      const props = tree.byId.get(variant.id)?.appProperties;
      const path = originalPath(variant.path);
      const linked = props?.dvsConflictOf;
      // Legacy names are suggestions for explicit review, never a signal to delete.
      const legacy = !linked && props?.dvsManaged !== "3" && path !== variant.path;
      const main = linked ? index.get(linked) : legacy ? byPath.get(key(path)) : undefined;
      if (
        main &&
        main.id !== variant.id &&
        !deleted.has(main.id) &&
        isNote(main.path) === isNote(variant.path)
      )
        conflicts.push({ main, variant, legacy, device: props?.dvsSource });
    }
    return { entries, conflicts, retired, protocol: 3 };
  }
  async resolve(d: Resolution, device: string): Promise<{ outcome: Outcome }> {
    ensure(
      d && validID(d.opId) && validEntry(d.main) && validEntry(d.variant) && d.main.id !== d.variant.id,
    );
    ensure(["main", "variant", "both", "auto", "merge"].includes(d.choice));
    const merging = d.choice === "merge" || d.choice === "auto";
    if (merging) {
      ensure(
        isNote(d.main.path) && typeof d.text === "string" && compatible(d.main.path, d.text),
        "not_text",
      );
      ensure(sizeOf(d.text!) <= MAX_TEXT, "too_large", 413);
    } else ensure(d.text === undefined);
    const receipt = await hash(
      JSON.stringify([
        this.root,
        device,
        d.opId,
        d.main.id,
        d.main.hash,
        d.variant.id,
        d.variant.hash,
        d.choice,
        d.text ?? null,
      ]),
    );
    const existing = this.store.get<Close>(this.closed(d.variant.id));
    if (existing) {
      const saved = this.store.get<Outcome>("outcome:" + receipt);
      ensure(existing.receipt === receipt && saved, "already_resolved", 409);
      return { outcome: saved };
    }
    const view = await this.view(true);
    const pair = view.conflicts.find((x) => x.variant.id === d.variant.id && x.main.id === d.main.id);
    ensure(pair && same(pair.main, d.main) && same(pair.variant, d.variant), "conflict_changed", 409);
    ensure(d.choice !== "auto" || !pair.legacy, "conflict_changed", 409);
    ensure(!view.conflicts.some((x) => x.main.id === pair.variant.id), "nested_conflict", 409);
    const { main, variant } = pair;
    const reason = d.choice === "auto" ? "auto" : "resolve";
    await this.api.head(main);
    await this.api.head(variant);
    await this.history.save(this.root, main, receipt, reason, "main");
    await this.history.save(this.root, variant, receipt, reason, "variant");
    const chosen = merging ? d.text! : d.choice === "variant" ? await this.api.read(variant) : undefined;
    await this.api.head(main);
    await this.api.head(variant);
    let result = main;
    if (chosen !== undefined && (await hash(chosen)) !== main.hash) {
      result = await this.api.write({ base: main, path: main.path, content: chosen, opId: receipt });
    }
    const at = Date.now();
    const outcome: Outcome = { main: result, variant, choice: d.choice, at };
    const both = d.choice === "both";
    this.store.transaction(() => {
      this.store.set("outcome:" + receipt, outcome, at + 30 * 86400000);
      this.store.set(this.closed(variant.id), {
        receipt,
        at,
        both,
        variant: { id: variant.id, path: variant.path, hash: variant.hash },
      });
      if (!both) this.store.set(this.pending(variant.id), variant);
    });
    if (!both) await this.clean(variant);
    return { outcome };
  }
}
