export interface KeyedTab {
  name: string;
  session: string;
  socket?: string;
}

/** The identity of a saved tab: socket plus session, the same key restore() uses. */
export function tabKey(t: KeyedTab): string {
  return `${t.socket ?? ''}\n${t.session}`;
}

/** Saved entries whose key is absent from the newly detected list. */
export function droppedBy(existing: KeyedTab[], detected: KeyedTab[]): KeyedTab[] {
  const keep = new Set(detected.map(tabKey));
  return existing.filter((t) => !keep.has(tabKey(t)));
}
