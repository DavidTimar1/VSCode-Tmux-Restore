'use strict';
// The compiled extension end to end, with vscode and tmux detection replaced.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ttr-ext-'));
const storage = path.join(root, 'storage');
const file = path.join(storage, 'collections.json');
const state = new Map();
const ui = { messages: [], answer: undefined, pick: undefined, items: [], opened: [] };
const commands = new Map();
let terminals = [];
let auto;

class TabInputTerminal {}
const message = async (text, ...rest) => {
  ui.messages.push(text);
  return rest.includes(ui.answer) ? ui.answer : undefined;
};
const event = () => ({ dispose() {} });
const vscode = {
  TabInputTerminal,
  TerminalLocation: { Panel: 1, Editor: 2 },
  env: { shell: '/bin/bash' },
  commands: { registerCommand: (id, fn) => (commands.set(id, fn), { dispose() {} }) },
  window: {
    get terminals() { return terminals; },
    get tabGroups() {
      return { all: [{ viewColumn: 1, tabs: terminals.map((t) => ({ label: t.name, input: new TabInputTerminal() })) }], onDidChangeTabs: event };
    },
    createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }),
    createTerminal: (o) => ({ sendText: (cmd) => ui.opened.push({ name: o.name, cmd }) }),
    showInformationMessage: message,
    showWarningMessage: message,
    showErrorMessage: message,
    showQuickPick: async (items) => {
      ui.items = await items;
      return ui.pick?.(ui.items);
    },
    onDidOpenTerminal: event,
    onDidCloseTerminal: event,
    onDidStartTerminalShellExecution: event,
  },
};
const load = Module._load;
Module._load = function (request, ...rest) {
  return request === 'vscode' ? vscode : load.call(this, request, ...rest);
};

const detect = require('../out/detect');
detect.hasProc = () => true;
detect.collectClients = async () => [];
detect.matchShell = (pid) => ({ session: `s${pid}`, socket: undefined, clientPid: pid });
let live = new Set();
detect.listSessions = async () => live;
global.setInterval = (fn) => ((auto = fn), 0);
const extension = require('../out/extension');

const open = (n) => (terminals = Array.from({ length: n }, (_, i) => ({ name: `t${i}`, processId: Promise.resolve(i), exitStatus: undefined })));
const settle = () => new Promise((r) => setTimeout(r, 50));
const server = () => JSON.parse(fs.readFileSync(file, 'utf8')).collections;
const run = async (name) => {
  await commands.get(`tmuxTabRestore.${name}`)();
  await settle();
};
const autoSave = async () => {
  auto();
  await settle();
};
async function activate() {
  extension.activate({
    subscriptions: [],
    storageUri: { fsPath: storage },
    workspaceState: { get: (k) => structuredClone(state.get(k)), update: async (k, v) => void state.set(k, structuredClone(v)) },
  });
  await settle();
}

test('save, reload, pick, restore and lose either copy', async (t) => {
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  await activate();

  open(14);
  ui.answer = 'Save';
  await run('save');
  assert.strictEqual(server().length, 1);
  assert.strictEqual(ui.messages.at(-1), 'Tmux Restore: saved 14 tabs.');

  const before = fs.readFileSync(file, 'utf8');
  open(0);
  await run('save');
  await autoSave();
  assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
  assert.match(ui.messages.at(-1), /no tmux tab is open, so nothing was saved\. Your earlier/);

  for (const n of [2, 14]) {
    open(n);
    await autoSave();
  }
  assert.deepStrictEqual(server().map((c) => [c.kind, c.tabs.length]).sort(), [['auto', 14], ['manual', 14]]);
  for (let n = 13; n >= 9; n--) {
    open(n);
    await autoSave();
  }
  assert.deepStrictEqual(server().map((c) => c.tabs.length).sort((a, b) => a - b), [9, 14, 14]);

  await activate();
  open(3);
  await autoSave();
  assert.deepStrictEqual(server().map((c) => c.tabs.length).sort((a, b) => a - b), [3, 9, 14, 14]);

  open(0);
  live = new Set(Array.from({ length: 9 }, (_, i) => `s${i}`));
  ui.pick = () => undefined;
  const messages = ui.messages.length;
  await run('restore');
  assert.strictEqual(ui.opened.length, 0);
  assert.strictEqual(ui.messages.length, messages);
  assert.match(ui.items[0].label, /3 tabs/);
  const full = ui.items.find((i) => i.collection.tabs.length === 14);
  assert.match(full.description, /9 of 14 running/);
  assert.match(full.detail, /t8, t9 \(not running\)/);

  ui.pick = (items) => items.find((i) => i.collection.tabs.length === 14);
  await run('restore');
  assert.strictEqual(ui.opened.length, 14);
  assert.deepStrictEqual(ui.opened[0], { name: 't0', cmd: "tmux new-session -A -s 's0'" });
  assert.strictEqual(ui.messages.at(-1), 'Tmux Restore: restored 14 tabs, 5 of them as new empty sessions.');

  const all = server().map((c) => c.id).sort();
  fs.rmSync(file);
  await activate();
  assert.deepStrictEqual(server().map((c) => c.id).sort(), all);
  state.clear();
  await activate();
  assert.deepStrictEqual(state.get('tmuxTabRestore.collections').collections.map((c) => c.id).sort(), all);

  // A file put there before the first start is read and merged.
  state.clear();
  fs.writeFileSync(file, JSON.stringify({ version: 1, collections: [{ id: 'seeded', firstSaved: '2026-01-01T00:00:00.000Z', lastSaved: '2026-01-01T00:00:00.000Z', kind: 'manual', tabs: [{ name: 'a', session: 'b', group: 1, index: 0 }] }] }));
  await activate();
  assert.deepStrictEqual(state.get('tmuxTabRestore.collections').collections.map((c) => c.id), ['seeded']);
});
