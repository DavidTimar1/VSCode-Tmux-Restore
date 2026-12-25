/** The history of saved collections. Pure: no vscode, no file system. */

export interface SavedTab {
  name: string;
  session: string;
  socket?: string;
  /** Editor group, 1..n; absent when no editor tab matched or saved by 0.1.8 and earlier. */
  group?: number;
  /** Position among the terminal tabs of that group, from 0. */
  index?: number;
  /** True when the terminal sat in the terminal panel at save time (no editor tab matched); absent in 0.1.9 and earlier. */
  panel?: boolean;
}

export interface Collection {
  id: string;
  firstSaved: string;
  lastSaved: string;
  kind: 'manual' | 'auto';
  tabs: SavedTab[];
}

/** What one window run remembers for its automatic saves. */
export interface AutoRun {
  /** The only automatic collection this run may edit. */
  live?: Collection;
  /** The tabs of the last automatic state: what the next detection is compared with. */
  ref?: SavedTab[];
  /** When the live collection began by losing a tab, in ms. */
  lossAt?: number;
}

export interface AutoPlan {
  run: AutoRun;
  upsert?: Collection;
  /** The live collection, when it became identical to the newest other automatic one. */
  remove?: string;
}

/** How many collections of each kind are kept. */
export const LIMIT = 20;
/** Tabs lost this soon after a collection began by losing one update it in place. */
export const LOSS_WINDOW_MS = 10 * 60 * 1000;

/** The identity of a saved tab: socket plus session, the same key restore uses. */
export function tabKey(t: { session: string; socket?: string }): string {
  return `${t.socket ?? ''}\n${t.session}`;
}

export function setKey(tabs: SavedTab[]): string {
  return [...new Set(tabs.map(tabKey))].sort().join('\0');
}

/** A tab from untrusted data with its known fields only, or undefined when a field has the wrong type. */
export function parseTab(v: unknown): SavedTab | undefined {
  const t = v as SavedTab;
  if (!t || typeof t.name !== 'string' || typeof t.session !== 'string' ||
    (t.socket !== undefined && typeof t.socket !== 'string') ||
    (t.group !== undefined && typeof t.group !== 'number') ||
    (t.index !== undefined && typeof t.index !== 'number') ||
    (t.panel !== undefined && typeof t.panel !== 'boolean')) {
    return undefined;
  }
  const r: SavedTab = { name: t.name, session: t.session };
  if (t.socket !== undefined) {
    r.socket = t.socket;
  }
  if (t.group !== undefined) {
    r.group = t.group;
  }
  if (t.index !== undefined) {
    r.index = t.index;
  }
  if (t.panel !== undefined) {
    r.panel = t.panel;
  }
  return r;
}

function parseTabs(v: unknown[]): SavedTab[] {
  return v.map(parseTab).filter((t): t is SavedTab => t !== undefined);
}

const isTime = (v: unknown): v is string => typeof v === 'string' && Number.isFinite(Date.parse(v));

/** Validate a list from untrusted data. `rejected` counts the collections and tabs that were left out. */
export function parseCollections(list: unknown[]): { collections: Collection[]; rejected: number } {
  const collections: Collection[] = [];
  let rejected = 0;
  for (const v of list) {
    const c = v as Collection;
    if (!c || typeof c.id !== 'string' || c.id === '' || (c.kind !== 'manual' && c.kind !== 'auto') ||
      !isTime(c.firstSaved) || !isTime(c.lastSaved) || !Array.isArray(c.tabs)) {
      rejected++;
      continue;
    }
    const tabs = parseTabs(c.tabs);
    rejected += c.tabs.length - tabs.length;
    if (tabs.length > 0) {
      collections.push({ id: c.id, firstSaved: c.firstSaved, lastSaved: c.lastSaved, kind: c.kind, tabs });
    }
  }
  return { collections, rejected };
}

export function newestFirst(list: Collection[]): Collection[] {
  return list.slice().sort((a, b) => Date.parse(b.lastSaved) - Date.parse(a.lastSaved) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** The newest LIMIT of each kind, newest first; `keepId` is never dropped. */
export function applyLimits(list: Collection[], keepId?: string): Collection[] {
  const count = { manual: 0, auto: 0 };
  return newestFirst(list).filter((c) => ++count[c.kind] <= LIMIT || c.id === keepId);
}

/** Both copies by id, the later last-saved time winning, within the limits. */
export function mergeCollections(a: Collection[], b: Collection[], keepId?: string): Collection[] {
  const byId = new Map<string, Collection>();
  for (const c of a.concat(b)) {
    const have = byId.get(c.id);
    if (!have || Date.parse(c.lastSaved) > Date.parse(have.lastSaved)) {
      byId.set(c.id, c);
    }
  }
  return applyLimits([...byId.values()], keepId);
}

/** The single list 0.1.x kept, as a collection; undefined when it is empty or not a list. */
export function fromOldState(v: unknown): Collection | undefined {
  const s = v as { savedAt?: unknown; tabs?: unknown } | undefined;
  if (!s || !Array.isArray(s.tabs)) {
    return undefined;
  }
  const tabs = parseTabs(s.tabs);
  if (tabs.length === 0) {
    return undefined;
  }
  const at = isTime(s.savedAt) ? s.savedAt : new Date(0).toISOString();
  return { id: `v01-${at}`, firstSaved: at, lastSaved: at, kind: 'manual', tabs };
}

/**
 * What an automatic save does with the detected tabs (already in restore order); undefined when nothing changes.
 * An earlier collection is never edited. A lost tab starts a new collection, unless the live one itself
 * began by losing a tab less than LOSS_WINDOW_MS ago. A state identical to the newest other automatic
 * collection is not stored twice, so window reloads do not push older collections past the limit.
 */
export function planAuto(run: AutoRun, stored: Collection[], tabs: SavedTab[], now: number, newId: string): AutoPlan | undefined {
  if (tabs.length === 0) {
    return undefined;
  }
  const same = (a: SavedTab[]) => JSON.stringify(a) === JSON.stringify(tabs);
  if (run.ref && same(run.ref)) {
    return undefined;
  }
  const present = new Set(tabs.map(tabKey));
  const lost = !!run.ref && run.ref.some((t) => !present.has(tabKey(t)));
  const live = run.live && (!lost || (run.lossAt !== undefined && now - run.lossAt < LOSS_WINDOW_MS)) ? run.live : undefined;
  const lossAt = live ? run.lossAt : lost ? now : undefined;
  const newest = newestFirst(stored).find((c) => c.kind === 'auto' && c.id !== live?.id);
  if (newest && same(newest.tabs)) {
    return { run: { ref: tabs, lossAt }, remove: live?.id };
  }
  const at = new Date(now).toISOString();
  const upsert: Collection = { id: live?.id ?? newId, firstSaved: live?.firstSaved ?? at, lastSaved: at, kind: 'auto', tabs };
  return { run: { live: upsert, ref: tabs, lossAt }, upsert };
}

/**
 * What the picker lists, newest first: automatic collections with the same set of sessions show once,
 * and a manual one that is as new or newer hides them. Nothing is deleted.
 */
export function visibleCollections(list: Collection[]): Collection[] {
  const sorted = newestFirst(list);
  const manual = sorted.filter((c) => c.kind === 'manual');
  const seen = new Set<string>();
  return sorted.filter((c) => {
    if (c.kind === 'manual') {
      return true;
    }
    const key = setKey(c.tabs);
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return !manual.some((m) => Date.parse(m.lastSaved) >= Date.parse(c.lastSaved) && setKey(m.tabs) === key);
  });
}
