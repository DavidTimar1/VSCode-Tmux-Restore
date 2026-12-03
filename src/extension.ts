import * as vscode from 'vscode';
import { droppedBy } from './drops';
import { listLabels, restoreName, tabLabel } from './naming';
import { matchTabs, sortByPosition, GroupTabs } from './position';
import { collectClients, explainNoMatch, hasProc, matchShell, shq, typable, SocketReport } from './detect';

interface SavedTab {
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

interface SavedState {
  savedAt: string;
  tabs: SavedTab[];
}

const KEY = 'tmuxTabRestore.tabs';
const NO_PROC_MSG = 'Tmux Restore needs a Linux host with /proc. Install it in a Remote-SSH window on the Linux server.';

let out: vscode.OutputChannel;
let busy: Promise<unknown> = Promise.resolve();
/** False from window start: auto-save only adds tabs. True once Save or Restore ran in this window session: auto-save replaces the list. */
let replaceMode = false;

function log(s: string): void {
  out.appendLine(`[${new Date().toISOString()}] ${s}`);
}

/** Serialise save and restore runs so they never interleave. */
function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const run = busy.then(fn, fn);
  busy = run.catch(() => undefined);
  return run;
}

async function shellPid(t: vscode.Terminal): Promise<{ pid?: number; why?: string }> {
  if (t.exitStatus !== undefined) {
    return { why: 'terminal already exited' };
  }
  const pid = await Promise.race([
    Promise.resolve(t.processId),
    new Promise<undefined>((r) => setTimeout(() => r(undefined), 3000)),
  ]);
  if (pid === undefined) {
    return { why: 'processId undefined (extension terminal, not started yet, or timed out after 3 s)' };
  }
  return { pid };
}

function logReports(reports: SocketReport[]): void {
  for (const r of reports) {
    log(`  socket ${r.label}: ${r.note}`);
  }
}

interface Found {
  terminal: vscode.Terminal;
  tab: SavedTab;
}

async function detectAll(what: string): Promise<Found[]> {
  const reports = await collectClients();
  log(`${what}: ${vscode.window.terminals.length} terminal(s) open`);
  logReports(reports);
  const found: Found[] = [];
  const groups: GroupTabs[] = vscode.window.tabGroups.all.map((g) => ({
    viewColumn: g.viewColumn,
    labels: g.tabs.map((tab) => (tab.input instanceof vscode.TabInputTerminal ? tab.label : undefined)),
  }));
  const terminals = vscode.window.terminals;
  const match = matchTabs(terminals.map((t) => t.name), groups);
  for (const [i, t] of terminals.entries()) {
    const { pid, why } = await shellPid(t);
    if (pid === undefined) {
      log(`  terminal '${t.name}': skipped, ${why}`);
      continue;
    }
    const m = matchShell(pid, reports);
    if (!m) {
      log(`  terminal '${t.name}' shell pid ${pid}: no tmux session, ${explainNoMatch(reports)}`);
      continue;
    }
    log(`  terminal '${t.name}' shell pid ${pid}: matched client pid ${m.clientPid}, session '${m.session}', socket ${m.socket ?? 'default'}`);
    const tab: SavedTab = { name: t.name, session: m.session };
    if (m.socket) {
      tab.socket = m.socket;
    }
    const pos = match.positions[i];
    if (pos) {
      tab.group = pos.group;
      tab.index = pos.index;
      log(`    editor group ${pos.group}, index ${pos.index}`);
    } else {
      tab.panel = true;
      log(`    no editor tab matched, saved as a panel tab; terminal tab labels seen: ${match.labelsSeen.length ? match.labelsSeen.map((l) => JSON.stringify(l)).join(', ') : '(none)'}`);
    }
    found.push({ terminal: t, tab });
  }
  return found;
}

function load(ctx: vscode.ExtensionContext): SavedTab[] {
  const s = ctx.workspaceState.get<SavedState>(KEY);
  if (!s || !Array.isArray(s.tabs)) {
    return [];
  }
  return s.tabs.filter(
    (t) => t && typeof t.name === 'string' && typeof t.session === 'string' && (t.socket === undefined || typeof t.socket === 'string') &&
      (t.group === undefined || typeof t.group === 'number') &&
      (t.index === undefined || typeof t.index === 'number') &&
      (t.panel === undefined || typeof t.panel === 'boolean'),
  );
}

async function save(ctx: vscode.ExtensionContext, manual: boolean): Promise<void> {
  if (!hasProc()) {
    if (manual) {
      void vscode.window.showWarningMessage(NO_PROC_MSG);
    }
    return;
  }
  await exclusive(async () => {
    const mode = manual || replaceMode ? 'replace' : 'merge';
    const what = `${manual ? 'Save (manual)' : 'Save (auto)'}, mode ${mode}`;
    const found = await detectAll(what);
    const detected = found.map((f) => f.tab);
    const existing = load(ctx);
    if (manual) {
      const dropped = droppedBy(existing, detected);
      const lines = [
        detected.length > 0
          ? `Save ${detected.length} tab(s): ${listLabels(detected)}.`
          : 'No tab is attached to tmux, so this save leaves the saved list empty.',
      ];
      if (dropped.length > 0) {
        lines.push(`It removes ${dropped.length} saved tab(s): ${listLabels(dropped)}.`);
      }
      // Modal inside exclusive() so no other save or restore writes while the dialog is open; Cancel and Escape return undefined.
      const ok = 'Save';
      const pick = await vscode.window.showWarningMessage(`Tmux Restore: ${lines.join(' ')}`, { modal: true }, ok);
      if (pick !== ok) {
        log(`${what}: cancelled by user, kept ${existing.length} saved tab(s)`);
        return;
      }
      replaceMode = true;
    }
    let tabs = sortByPosition(detected);
    if (!manual && detected.length === 0 && existing.length > 0) {
      log(`${what}: no tmux tabs found, kept the ${existing.length} saved tab(s)`);
      return;
    }
    if (!manual && !replaceMode) {
      const keyOf = (t: SavedTab) => `${t.socket ?? ''}\n${t.session}`;
      const known = new Set(existing.map(keyOf));
      const now = new Map(detected.map((t) => [keyOf(t), t]));
      const added = detected.filter((t) => !known.has(keyOf(t)));
      // Entries still detected take their fresh position; others keep the saved one.
      const refreshed = existing.map((t) => {
        const d = now.get(keyOf(t));
        if (!d) {
          return t;
        }
        const r: SavedTab = { name: t.name, session: t.session };
        if (t.socket) {
          r.socket = t.socket;
        }
        if (d.group !== undefined && d.index !== undefined) {
          r.group = d.group;
          r.index = d.index;
        } else if (d.panel) {
          r.panel = true;
        }
        return r;
      });
      tabs = sortByPosition(refreshed.concat(added));
      log(`${what}: ${added.length} new tab(s) added, no entry removed`);
    }
    if (!manual && JSON.stringify(existing) === JSON.stringify(tabs)) {
      return;
    }
    const state: SavedState = { savedAt: new Date().toISOString(), tabs };
    await ctx.workspaceState.update(KEY, state);
    log(`${what}: saved ${tabs.length} tab(s)`);
    if (manual) {
      void vscode.window.showInformationMessage(
        `Tmux Restore: saved ${tabs.length} tab(s)` +
          (tabs.length
            ? `: ${listLabels(tabs)}`
            : '. No tab is attached to tmux; see "Tmux Restore: Show detection log".'),
      );
    }
  });
}

async function restore(ctx: vscode.ExtensionContext): Promise<void> {
  if (!hasProc()) {
    void vscode.window.showWarningMessage(NO_PROC_MSG);
    return;
  }
  const pendingTabs = load(ctx);
  const pending = pendingTabs.length;
  if (pending > 0) {
    // Modal so a stray click on the title-bar icon cannot open tabs; Cancel and Escape both return undefined.
    const ok = 'Restore';
    const pick = await vscode.window.showWarningMessage(
      `Tmux Restore: reopen ${pending} saved tab(s): ${listLabels(pendingTabs)}. Sessions already open in this window are skipped.`,
      { modal: true },
      ok,
    );
    if (pick !== ok) {
      log('Restore: cancelled by user');
      return;
    }
  }
  replaceMode = true;
  await exclusive(async () => {
    const saved = load(ctx);
    if (saved.length === 0) {
      log('Restore: nothing saved');
      void vscode.window.showInformationMessage('Tmux Restore: no saved tabs. Run "Tmux Restore: Save tabs" first.');
      return;
    }
    const attached = await detectAll('Restore');
    const have = new Set(attached.map((f) => `${f.tab.socket ?? ''}\n${f.tab.session}`));
    let opened = 0;
    const skipped: string[] = [];
    for (const tab of sortByPosition(saved)) {
      const key = `${tab.socket ?? ''}\n${tab.session}`;
      if (have.has(key)) {
        skipped.push(`${tabLabel(tab)} (already open)`);
        log(`  skip '${tab.session}': already attached in a tab of this window`);
        continue;
      }
      if (!typable(tab.session) || (tab.socket !== undefined && !typable(tab.socket))) {
        skipped.push(`${tabLabel(tab)} (unsafe characters)`);
        log(`  skip ${JSON.stringify(tab.session)}: value contains control characters`);
        continue;
      }
      const cmd = `tmux ${tab.socket ? `-S ${shq(tab.socket)} ` : ''}new-session -A -s ${shq(tab.session)}`;
      const inPanel = tab.panel === true;
      const positioned = !inPanel && tab.group !== undefined && tab.index !== undefined;
      const term = vscode.window.createTerminal({
        name: restoreName(tab, vscode.env.shell),
        location: inPanel
          ? vscode.TerminalLocation.Panel
          : positioned ? { viewColumn: tab.group as vscode.ViewColumn, preserveFocus: true } : vscode.TerminalLocation.Editor,
      });
      term.sendText(cmd, true);
      have.add(key);
      opened++;
      log(`  restored '${tab.session}' ${inPanel ? 'in the panel' : 'in the editor area'}${positioned ? `, group ${tab.group}, index ${tab.index}` : ''}: ${cmd}`);
    }
    void vscode.window.showInformationMessage(
      `Tmux Restore: restored ${opened} tab(s)` + (skipped.length ? `, skipped ${skipped.length}: ${skipped.join(', ')}` : ''),
    );
  });
}

export function activate(ctx: vscode.ExtensionContext): void {
  out = vscode.window.createOutputChannel('Tmux Restore');
  ctx.subscriptions.push(out);
  ctx.subscriptions.push(
    vscode.commands.registerCommand('tmuxTabRestore.save', () => save(ctx, true)),
    vscode.commands.registerCommand('tmuxTabRestore.restore', () => restore(ctx)),
    vscode.commands.registerCommand('tmuxTabRestore.showLog', () => out.show(true)),
  );
  if (!hasProc()) {
    log(NO_PROC_MSG);
    return;
  }
  const auto = () => void save(ctx, false).catch((e) => log(`Save (auto) failed: ${e}`));
  let timer: NodeJS.Timeout | undefined;
  const schedule = () => {
    if (timer) {
      clearTimeout(timer);
    }
    timer = setTimeout(auto, 2000);
  };
  const iv = setInterval(auto, 30000);
  // A tmux command started in a tab: save 2 s and 6 s later, once tmux has attached.
  // Needs shell integration; without it the event never fires and the 30 s timer covers it.
  const tmuxTimers = new Set<NodeJS.Timeout>();
  const onShellStart = (e: vscode.TerminalShellExecutionStartEvent) => {
    if (!e.execution.commandLine.value.trim().startsWith('tmux')) {
      return;
    }
    log(`tmux command started in '${e.terminal.name}', saving in 2 s`);
    for (const ms of [2000, 6000]) {
      const t = setTimeout(() => {
        tmuxTimers.delete(t);
        auto();
      }, ms);
      tmuxTimers.add(t);
    }
  };
  ctx.subscriptions.push(
    vscode.window.onDidOpenTerminal(schedule),
    vscode.window.onDidCloseTerminal(schedule),
    // Moving or reordering terminal tabs: only events that touch a terminal tab, so editing files saves nothing.
    vscode.window.tabGroups.onDidChangeTabs((e) => {
      if ([...e.opened, ...e.closed, ...e.changed].some((t) => t.input instanceof vscode.TabInputTerminal)) {
        schedule();
      }
    }),
    vscode.window.onDidStartTerminalShellExecution(onShellStart),
    {
      dispose: () => {
        if (timer) {
          clearTimeout(timer);
        }
        tmuxTimers.forEach(clearTimeout);
        tmuxTimers.clear();
        clearInterval(iv);
      },
    },
  );
  log('Tmux Restore active on a Linux host');
}

export function deactivate(): void {}
