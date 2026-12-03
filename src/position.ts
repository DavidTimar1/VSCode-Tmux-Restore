/** One editor group: its view column and the label of each tab in it, in order; a tab that is not a terminal is `undefined`. */
export interface GroupTabs {
  viewColumn: number;
  labels: (string | undefined)[];
}

export interface Position {
  /** Editor group, normalised to 1..n in view column order. */
  group: number;
  /** Position among the terminal tabs of that group, from 0. */
  index: number;
}

export interface MatchResult {
  /** One entry per terminal name given, in the same order; undefined when no editor tab matched. */
  positions: (Position | undefined)[];
  /** One entry per terminal name: true when no editor tab matched, so the terminal is taken to sit in the panel. */
  panel: boolean[];
  /** Every terminal tab label seen, in scan order. */
  labelsSeen: string[];
}

/**
 * Match terminals to editor tabs by name. With several equal names the k-th terminal takes the k-th tab of that label,
 * scanning groups by view column, then index. Groups are then renumbered 1..n over the groups that hold a match
 * (columns 1 and 3 become 1 and 2); index counts terminal tabs only.
 */
export function matchTabs(terminalNames: string[], groups: GroupTabs[]): MatchResult {
  const sorted = groups.slice().sort((a, b) => a.viewColumn - b.viewColumn);
  const byLabel = new Map<string, { viewColumn: number; index: number }[]>();
  const labelsSeen: string[] = [];
  for (const g of sorted) {
    let idx = 0;
    for (const label of g.labels) {
      if (label === undefined) {
        continue;
      }
      labelsSeen.push(label);
      const list = byLabel.get(label) ?? [];
      list.push({ viewColumn: g.viewColumn, index: idx });
      byLabel.set(label, list);
      idx++;
    }
  }
  const taken = new Map<string, number>();
  const raw = terminalNames.map((name) => {
    const k = taken.get(name) ?? 0;
    taken.set(name, k + 1);
    return byLabel.get(name)?.[k];
  });
  const cols = [...new Set(raw.filter((r) => r !== undefined).map((r) => r!.viewColumn))].sort((a, b) => a - b);
  const positions = raw.map((r) => (r ? { group: cols.indexOf(r.viewColumn) + 1, index: r.index } : undefined));
  return { positions, panel: positions.map((p) => p === undefined), labelsSeen };
}

export interface Placed {
  group?: number;
  index?: number;
  panel?: boolean;
}

/** Order by group, then index; then entries without a position in their current order; panel entries last, in their current order. */
export function sortByPosition<T extends Placed>(items: T[]): T[] {
  const has = (t: T) => typeof t.group === 'number' && typeof t.index === 'number';
  const placed = items.filter(has).sort((a, b) => a.group! - b.group! || a.index! - b.index!);
  const rest = items.filter((t) => !has(t));
  return placed.concat(rest.filter((t) => !t.panel), rest.filter((t) => t.panel));
}
