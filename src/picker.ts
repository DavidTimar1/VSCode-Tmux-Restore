/** Texts of the restore picker and of the restore result. Pure. */
import { Collection, SavedTab, tabKey } from './history';
import { restoreName } from './naming';
import { sortByPosition } from './position';

/** Per tab key: true running, false gone, absent when tmux could not be asked. */
export type Running = Map<string, boolean>;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export const count = (n: number) => `${n} ${n === 1 ? 'tab' : 'tabs'}`;

export function age(elapsedMs: number): string {
  const min = Math.floor(elapsedMs / 60000);
  const ago = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'} ago`;
  if (min < 1) {
    return 'just now';
  }
  if (min < 60) {
    return ago(min, 'minute');
  }
  const h = Math.floor(min / 60);
  return h < 48 ? ago(h, 'hour') : ago(Math.floor(h / 24), 'day');
}

/** UTC, because the server cannot know the user's timezone. */
export function stamp(iso: string, now: number): string {
  const d = new Date(iso);
  const two = (n: number) => String(n).padStart(2, '0');
  const year = d.getUTCFullYear() === new Date(now).getUTCFullYear() ? '' : ` ${d.getUTCFullYear()}`;
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}${year} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())} UTC`;
}

function runningText(tabs: SavedTab[], running: Running): string {
  const states = tabs.map((t) => running.get(tabKey(t)));
  if (states.includes(undefined)) {
    return 'running state unknown';
  }
  const n = states.filter(Boolean).length;
  if (tabs.length === 1) {
    return n ? 'running' : 'not running';
  }
  return n === tabs.length ? 'all running' : n === 0 ? 'none running' : `${n} of ${tabs.length} running`;
}

export function pickerText(c: Collection, running: Running, now: number, shell?: string): { label: string; description: string; detail: string } {
  const tabs = sortByPosition(c.tabs);
  const text = runningText(tabs, running);
  const marks = text !== 'running state unknown';
  return {
    label: `$(${c.kind === 'manual' ? 'save' : 'sync'}) ${age(now - Date.parse(c.lastSaved))}, ${count(tabs.length)}`,
    description: `saved ${c.kind === 'manual' ? 'by you' : 'automatically'}, ${stamp(c.lastSaved, now)}, ${text}`,
    detail: tabs.map((t) => restoreName(t, shell) + (marks && running.get(tabKey(t)) === false ? ' (not running)' : '')).join(', '),
  };
}

/** `empty` counts the opened tabs whose session was gone; `skipped` holds "name (why)". */
export function restoredText(total: number, opened: number, empty: number, open: number, skipped: string[]): string {
  if (total > 0 && open === total) {
    return `Tmux Restore: ${total === 1 ? 'the tab is' : `all ${total} tabs are`} already open.`;
  }
  const fresh = empty ? `, ${empty} of them as ${empty === 1 ? 'a new empty session' : 'new empty sessions'}` : '';
  const skip = skipped.length ? ` Skipped ${skipped.length}: ${skipped.join(', ')}.` : '';
  return `Tmux Restore: restored ${count(opened)}${fresh}.${skip}`;
}
