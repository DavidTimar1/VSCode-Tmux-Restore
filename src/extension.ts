import { randomUUID } from 'crypto';
import * as vscode from 'vscode';
import { AutoRun, Collection, planAuto, SavedTab, tabKey, visibleCollections } from './history';
import { listLabels, restoreName } from './naming';
import { count, pickerText, restoredText, Running } from './picker';
import { matchTabs, sortByPosition, GroupTabs } from './position';
import { collectClients, explainNoMatch, hasProc, listSessions, matchShell, shq, typable, SocketReport } from './detect';
import { Store, WriteResult } from './store';

const NO_PROC_MSG = 'Tmux Restore needs a Linux host with /proc. Install it in a Remote-SSH window on the Linux server.';

let out: vscode.OutputChannel;
let store: Store;
let busy: Promise<unknown> = Promise.resolve();
/** This window run's automatic collection. */
let run: AutoRun = {};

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

async function detectTabs(what: string): Promise<SavedTab[]> {
  return sortByPosition((await detectAll(what)).map((f) => f.tab));
}

async function autoSave(): Promise<void> {
  await exclusive(async () => {
    const what = 'Save (auto)';
    const tabs = await detectTabs(what);
    if (tabs.length === 0) {
      log(`${what}: no tmux tabs found, nothing written`);
      return;
    }
    if (run.ref && JSON.stringify(run.ref) === JSON.stringify(tabs)) {
      return;
    }
    const plan = planAuto(run, await store.load(), tabs, Date.now(), randomUUID());
    if (!plan) {
      return;
    }
    if (plan.upsert || plan.remove) {
      const r = await store.write(plan);
      if (r.localError && (!r.hasServer || r.serverError)) {
        return;
      }
      log(plan.upsert ? `${what}: saved ${count(tabs.length)} to collection ${plan.upsert.id}` : `${what}: same as the newest automatic collection, not stored twice`);
    }
    run = plan.run;
  });
}

async function manualSave(): Promise<void> {
  if (!hasProc()) {
    void vscode.window.showWarningMessage(NO_PROC_MSG);
    return;
  }
  const what = 'Save (manual)';
  const tabs = await exclusive(() => detectTabs(what));
  if (tabs.length === 0) {
    log(`${what}: no tmux tab is open, nothing written`);
    const nothing = 'Tmux Restore: no tmux tab is open, so nothing was saved.';
    if ((await exclusive(() => store.load())).length === 0) {
      void vscode.window.showWarningMessage(`${nothing} Open tmux in a terminal tab, then save again.`);
      return;
    }
    const button = 'Restore tabs';
    if ((await vscode.window.showWarningMessage(`${nothing} Your earlier collections are unchanged.`, button)) === button) {
      await restore();
    }
    return;
  }
  // Outside exclusive() so automatic saves go on while the dialog is open; this save only adds.
  const ok = 'Save';
  const pick = await vscode.window.showInformationMessage(
    `Save ${tabs.length} tmux ${tabs.length === 1 ? 'tab' : 'tabs'}?`,
    { modal: true, detail: `${listLabels(tabs)}. This adds a new saved collection.` },
    ok,
  );
  if (pick !== ok) {
    log(`${what}: cancelled by user`);
    return;
  }
  const at = new Date().toISOString();
  const collection: Collection = { id: randomUUID(), firstSaved: at, lastSaved: at, kind: 'manual', tabs };
  let r: WriteResult;
  try {
    r = await exclusive(() => store.write({ upsert: collection }));
  } catch (e) {
    r = { hasServer: false, localError: e instanceof Error ? e.message : String(e) };
  }
  const saved = `Tmux Restore: saved ${count(tabs.length)}`;
  if (r.localError && (!r.hasServer || r.serverError)) {
    log(`${what}: failed`);
    void vscode.window.showErrorMessage(`Tmux Restore: could not save (${r.serverError ?? r.localError}). Your earlier collections are unchanged.`);
    return;
  }
  log(`${what}: saved ${count(tabs.length)} to collection ${collection.id}`);
  if (r.localError) {
    void vscode.window.showWarningMessage(`${saved}, but only on the server (${r.localError}).`);
  } else if (r.serverError) {
    void vscode.window.showWarningMessage(`${saved}, but only on your computer (${r.serverError}).`);
  } else {
    void vscode.window.showInformationMessage(`${saved}.`);
  }
}

/** Ask tmux, once per socket, which of the tabs' sessions run. */
async function runningState(tabs: SavedTab[]): Promise<Running> {
  const sockets = new Map<string | undefined, Set<string> | undefined>();
  const running: Running = new Map();
  for (const t of tabs) {
    if (t.socket !== undefined && !typable(t.socket)) {
      continue;
    }
    if (!sockets.has(t.socket)) {
      sockets.set(t.socket, await listSessions(t.socket));
    }
    const sessions = sockets.get(t.socket);
    if (sessions) {
      running.set(tabKey(t), sessions.has(t.session));
    }
  }
  return running;
}

async function restore(): Promise<void> {
  if (!hasProc()) {
    void vscode.window.showWarningMessage(NO_PROC_MSG);
    return;
  }
  // exclusive() is not held while the picker is open, so automatic saves do not stall.
  const collections = visibleCollections(await exclusive(() => store.load()));
  if (collections.length === 0) {
    log('Restore: nothing saved');
    void vscode.window.showInformationMessage(
      'Tmux Restore: nothing saved for this workspace yet. Open tmux in a terminal tab, then run "Tmux Restore: Save tabs".',
    );
    return;
  }
  const items = runningState(collections.flatMap((c) => c.tabs)).then((running) =>
    collections.map((collection) => ({ ...pickerText(collection, running, Date.now(), vscode.env.shell), collection })),
  );
  const chosen = await vscode.window.showQuickPick(items, {
    title: 'Tmux Restore: choose tabs to restore',
    placeHolder: 'Newest first. Type a tab name to filter',
    matchOnDescription: true,
    matchOnDetail: true,
  });
  if (!chosen) {
    log('Restore: cancelled by user');
    return;
  }
  await exclusive(() => open(chosen.collection.tabs));
}

async function open(saved: SavedTab[]): Promise<void> {
  const attached = await detectAll('Restore');
  const have = new Set(attached.map((f) => tabKey(f.tab)));
  const running = await runningState(saved);
  let opened = 0;
  let empty = 0;
  let already = 0;
  const skipped: string[] = [];
  for (const tab of sortByPosition(saved)) {
    const key = tabKey(tab);
    const name = restoreName(tab, vscode.env.shell);
    if (have.has(key)) {
      already++;
      skipped.push(`${name} (already open)`);
      log(`  skip '${tab.session}': already attached in a tab of this window`);
      continue;
    }
    if (!typable(tab.session) || (tab.socket !== undefined && !typable(tab.socket))) {
      skipped.push(`${name} (unsafe characters)`);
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
    if (running.get(key) === false) {
      empty++;
    }
    log(`  restored '${tab.session}' ${inPanel ? 'in the panel' : 'in the editor area'}${positioned ? `, group ${tab.group}, index ${tab.index}` : ''}: ${cmd}`);
  }
  void vscode.window.showInformationMessage(restoredText(saved.length, opened, empty, already, skipped));
}

export function activate(ctx: vscode.ExtensionContext): void {
  out = vscode.window.createOutputChannel('Tmux Restore');
  ctx.subscriptions.push(out);
  run = {};
  store = new Store({
    dir: ctx.storageUri?.fsPath,
    local: ctx.workspaceState,
    log,
    onUnreadable: () =>
      void vscode.window.showWarningMessage(
        'Tmux Restore: the saved collections file on the server could not be read. It was renamed and kept, and the copy on your computer is used. See "Tmux Restore: Show detection log".',
      ),
  });
  ctx.subscriptions.push(
    vscode.commands.registerCommand('tmuxTabRestore.save', () => manualSave()),
    vscode.commands.registerCommand('tmuxTabRestore.restore', () => restore()),
    vscode.commands.registerCommand('tmuxTabRestore.showLog', () => out.show(true)),
  );
  if (!hasProc()) {
    log(NO_PROC_MSG);
    return;
  }
  log(`collections file on this host: ${store.file ?? 'none, no folder is open'}`);
  void exclusive(() => store.sync()).catch((e) => log(`Reading the collections failed: ${e}`));
  const auto = () => void autoSave().catch((e) => log(`Save (auto) failed: ${e}`));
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
