export interface NamedTab {
  name: string;
  session: string;
}

const GENERIC = new Set(['tmux', 'bash', 'zsh', 'sh', 'fish', 'dash', 'ksh', 'pwsh', 'powershell', 'node']);

/** How every message names a tab: saved name, then session in parentheses. */
export function tabLabel(t: NamedTab): string {
  return `${t.name} (${t.session})`;
}

/** At most `max` labels joined by commas, then how many more. */
export function listLabels(tabs: NamedTab[], max = 10): string {
  const shown = tabs.slice(0, max).map(tabLabel).join(', ');
  return tabs.length > max ? `${shown} and ${tabs.length - max} more` : shown;
}

function baseName(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] ?? '';
}

/** True when a saved tab name says nothing the user chose: empty, the session, tmux, a shell name, or the basename of the configured shell. Case-insensitive. */
export function isGenericName(name: string, session: string, shellPath?: string): boolean {
  const n = name.trim().toLowerCase();
  if (n === '' || n === session.trim().toLowerCase() || GENERIC.has(n)) {
    return true;
  }
  const shell = shellPath ? baseName(shellPath).toLowerCase() : '';
  return shell !== '' && n === shell;
}

/** The name a restored tab gets: the saved name unless generic, then the session. */
export function restoreName(t: NamedTab, shellPath?: string): string {
  return isGenericName(t.name, t.session, shellPath) ? t.session : t.name;
}
