'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = require('../out/history');
const p = require('../out/picker');
const { Store, sharedDir, LOCAL_KEY, OLD_KEY } = require('../out/store');

const MIN = 60000;
const T0 = Date.parse('2026-03-01T10:00:00Z');
const iso = (ms) => new Date(ms).toISOString();
const tabs = (n, from = 0) => Array.from({ length: n }, (_, i) => ({ name: `t${from + i}`, session: `s${from + i}`, group: 1, index: i }));
const col = (id, at, kind, list) => ({ id, firstSaved: iso(at), lastSaved: iso(at), kind, tabs: list });

/** Feeds automatic saves to a stored list the way the extension does. */
function window_(stored = []) {
  let run = {};
  let n = 0;
  const w = {
    stored,
    save(list, at) {
      const plan = h.planAuto(run, w.stored, list, at, `id${w.stored.length}-${n++}`);
      if (!plan) {
        return;
      }
      const gone = plan.upsert?.id ?? plan.remove;
      w.stored = w.stored.filter((c) => c.id !== gone).concat(plan.upsert ? [plan.upsert] : []);
      run = plan.run;
    },
    sizes: () => h.newestFirst(w.stored).map((c) => c.tabs.length),
  };
  return w;
}

test('growth updates the live collection in place', () => {
  const w = window_();
  for (let n = 1; n <= 14; n++) {
    w.save(tabs(n), T0 + n * MIN);
  }
  assert.deepStrictEqual(w.sizes(), [14]);
});

test('closing one by one leaves the full list and one remainder', () => {
  const w = window_();
  w.save(tabs(14), T0);
  for (let n = 13; n >= 1; n--) {
    w.save(tabs(n), T0 + (14 - n) * 1000);
  }
  assert.deepStrictEqual(w.sizes(), [1, 14]);
});

test('a loss 10 minutes after the remainder began starts another collection', () => {
  const w = window_();
  w.save(tabs(5), T0);
  w.save(tabs(4), T0 + MIN);
  w.save(tabs(3), T0 + 11 * MIN);
  assert.deepStrictEqual(w.sizes(), [3, 4, 5]);
});

test('no detected tab writes nothing', () => {
  assert.strictEqual(h.planAuto({}, [], [], T0, 'x'), undefined);
  const w = window_();
  w.save(tabs(3), T0);
  w.save([], T0 + MIN);
  assert.deepStrictEqual(w.sizes(), [3]);
});

test('an earlier collection is never edited by a new window run', () => {
  const earlier = col('old', T0, 'auto', tabs(14));
  const w = window_([earlier]);
  w.save(tabs(2), T0 + MIN);
  w.save(tabs(3), T0 + 2 * MIN);
  assert.deepStrictEqual(w.sizes(), [3, 14]);
  assert.deepStrictEqual(w.stored.find((c) => c.id === 'old'), earlier);
});

test('reloads that reattach the same tabs do not fill the history with copies', () => {
  let stored = [col('old', T0, 'auto', tabs(4))];
  for (let i = 1; i <= 30; i++) {
    const w = window_(stored);
    w.save(tabs(2), T0 + i * MIN);
    w.save(tabs(4), T0 + i * MIN + 1000);
    stored = w.stored;
  }
  assert.strictEqual(stored.length, 1);
});

test('the newest 20 of each kind are kept and the live one is never dropped', () => {
  const list = [];
  for (let i = 0; i < 25; i++) {
    list.push(col(`a${i}`, T0 + i * MIN, 'auto', tabs(1, i)), col(`m${i}`, T0 + i * MIN, 'manual', tabs(1, i)));
  }
  const kept = h.applyLimits(list);
  assert.strictEqual(kept.length, 40);
  assert.ok(!kept.some((c) => c.id === 'a4' || c.id === 'm4'));
  assert.ok(h.applyLimits(list, 'a0').some((c) => c.id === 'a0'));
});

test('duplicates are hidden, not deleted', () => {
  const list = [
    col('a-old', T0, 'auto', tabs(2)),
    col('a-new', T0 + 2 * MIN, 'auto', tabs(2)),
    col('a-b', T0 + 3 * MIN, 'auto', tabs(3)),
    col('m-older', T0 + MIN, 'manual', tabs(3)),
  ];
  assert.deepStrictEqual(h.visibleCollections(list).map((c) => c.id), ['a-b', 'a-new', 'm-older']);
  list.push(col('m-newer', T0 + 3 * MIN, 'manual', tabs(3)));
  assert.deepStrictEqual(h.visibleCollections(list).map((c) => c.id), ['m-newer', 'a-new', 'm-older']);
  assert.strictEqual(list.length, 5);
});

test('migration takes a non-empty 0.1.x list only', () => {
  const c = h.fromOldState({ savedAt: iso(T0), tabs: [{ name: 'a', session: 'b' }, { name: 1 }] });
  assert.deepStrictEqual(c.tabs, [{ name: 'a', session: 'b' }]);
  assert.strictEqual(c.lastSaved, iso(T0));
  assert.strictEqual(h.fromOldState({ savedAt: iso(T0), tabs: [] }), undefined);
  assert.strictEqual(h.fromOldState(undefined), undefined);
});

test('corrupt entries are left out and counted', () => {
  const good = col('ok', T0, 'auto', tabs(1));
  const r = h.parseCollections([null, 7, { ...good, id: '' }, { ...good, kind: 'x' }, { ...good, lastSaved: 'never' },
    { ...good, tabs: [{ name: 'a', session: 'b', group: '1' }, { name: 'a', session: 'b', extra: 1 }] }]);
  assert.strictEqual(r.rejected, 6);
  assert.deepStrictEqual(r.collections[0].tabs, [{ name: 'a', session: 'b' }]);
});

/** A store on a real temporary folder with an in-memory workspaceState. */
function rig(t, { dir = true, local = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ttr-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const state = { ...local };
  const events = { unreadable: 0, failLocal: false };
  const folder = dir ? path.join(root, 'storage') : undefined;
  const store = new Store({
    dir: folder,
    local: {
      get: (k) => (state[k] === undefined ? undefined : structuredClone(state[k])),
      update: async (k, v) => {
        if (events.failLocal) {
          throw new Error('disk full');
        }
        state[k] = structuredClone(v);
      },
    },
    log: () => {},
    onUnreadable: () => events.unreadable++,
  });
  const file = folder && path.join(folder, 'collections.json');
  const server = () => JSON.parse(fs.readFileSync(file, 'utf8')).collections;
  const ids = (l) => l.map((c) => c.id).sort();
  return { store, state, events, file, folder, server, ids, local: () => state[LOCAL_KEY].collections };
}

const one = col('one', T0, 'manual', tabs(2));

test('each copy is refilled from the other when it is gone', async (t) => {
  const r = rig(t);
  await r.store.write({ upsert: one });
  fs.rmSync(r.file);
  await r.store.sync();
  assert.deepStrictEqual(r.server(), [one]);
  delete r.state[LOCAL_KEY];
  await r.store.sync();
  assert.deepStrictEqual(r.local(), [one]);
});

test('an older copy loses and different collections are united', async (t) => {
  const newer = { ...one, lastSaved: iso(T0 + MIN), tabs: tabs(3) };
  const r = rig(t, { local: { [LOCAL_KEY]: { version: 1, migrated: true, collections: [one, col('local', T0, 'auto', tabs(1))] } } });
  fs.mkdirSync(r.folder);
  fs.writeFileSync(r.file, JSON.stringify({ version: 1, collections: [newer, col('server', T0, 'auto', tabs(1, 5))] }));
  await r.store.sync();
  for (const copy of [r.server(), r.local()]) {
    assert.deepStrictEqual(r.ids(copy), ['local', 'one', 'server']);
    assert.strictEqual(copy.find((c) => c.id === 'one').tabs.length, 3);
  }
});

test('an unreadable server file is kept aside and replaced from the local copy', async (t) => {
  const r = rig(t, { local: { [LOCAL_KEY]: { version: 1, migrated: true, collections: [one] } } });
  fs.mkdirSync(r.folder);
  fs.writeFileSync(r.file, '{ broken');
  await r.store.sync();
  assert.strictEqual(r.events.unreadable, 1);
  const aside = fs.readdirSync(r.folder).find((n) => n.startsWith('collections.json.bad-'));
  assert.strictEqual(fs.readFileSync(path.join(r.folder, aside), 'utf8'), '{ broken');
  assert.deepStrictEqual(r.server(), [one]);
});

test('a file with some invalid entries is kept aside before it is rewritten', async (t) => {
  const r = rig(t);
  fs.mkdirSync(r.folder);
  const raw = JSON.stringify({ version: 1, collections: [one, { id: 'bad' }] });
  fs.writeFileSync(r.file, raw);
  await r.store.sync();
  const aside = fs.readdirSync(r.folder).find((n) => n.startsWith('collections.json.bad-'));
  assert.strictEqual(fs.readFileSync(path.join(r.folder, aside), 'utf8'), raw);
  assert.deepStrictEqual(r.server(), [one]);
});

test('one copy failing does not stop the other', async (t) => {
  const r = rig(t);
  r.events.failLocal = true;
  const a = await r.store.write({ upsert: one });
  assert.strictEqual(a.localError, 'disk full');
  assert.deepStrictEqual(r.server(), [one]);
  r.events.failLocal = false;
  fs.rmSync(r.folder, { recursive: true });
  fs.writeFileSync(r.folder, 'a file where the folder should be');
  const b = await r.store.write({ upsert: one });
  assert.ok(b.serverError);
  assert.deepStrictEqual(r.local(), [one]);
});

test('with no storage folder workspaceState alone is used; the 0.1.x list migrates once', async (t) => {
  const old = { savedAt: iso(T0), tabs: tabs(2) };
  const r = rig(t, { dir: false, local: { [OLD_KEY]: old } });
  await r.store.sync();
  await r.store.sync();
  assert.strictEqual(r.local().length, 1);
  await r.store.write({ remove: r.local()[0].id });
  assert.deepStrictEqual(await r.store.load(), []);
  assert.deepStrictEqual(r.state[OLD_KEY], old);
});

test('a suffixed storage folder maps to the unsuffixed one', () => {
  const id = '0123456789abcdef'.repeat(2);
  const dir = (name) => path.join('ws', name, 'local.tmux-tab-restore');
  assert.strictEqual(sharedDir(dir(`${id}-1`)), dir(id));
  assert.strictEqual(sharedDir(dir(id)), dir(id));
  assert.strictEqual(sharedDir(dir('project-1')), dir('project-1'));
  assert.strictEqual(sharedDir(undefined), undefined);
});

test('two windows on one server file keep each other\'s collections', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ttr-two-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const id = 'a'.repeat(32);
  const make = (folder) => {
    const state = {};
    const store = new Store({
      dir: path.join(root, folder, 'ext'),
      local: { get: (k) => structuredClone(state[k]), update: async (k, v) => void (state[k] = structuredClone(v)) },
      log: () => {},
      onUnreadable: () => assert.fail('unreadable'),
    });
    return { store, state };
  };
  const a = make(id);
  const b = make(`${id}-1`);
  assert.strictEqual(a.store.file, b.store.file);
  const ids = async (w) => (await w.store.load()).map((c) => c.id).sort();
  await a.store.write({ upsert: col('a1', T0, 'auto', tabs(1)) });
  await b.store.write({ upsert: col('b1', T0, 'auto', tabs(2)) });
  await a.store.write({ upsert: col('a1', T0 + MIN, 'auto', tabs(3)) });
  await b.store.write({ upsert: col('b2', T0 + MIN, 'manual', tabs(4)) });
  assert.deepStrictEqual(await ids(a), ['a1', 'b1', 'b2']);
  assert.deepStrictEqual(await ids(b), ['a1', 'b1', 'b2']);
  const server = JSON.parse(fs.readFileSync(a.store.file, 'utf8')).collections;
  assert.strictEqual(server.find((c) => c.id === 'a1').tabs.length, 3);
});

test('picker and result texts', () => {
  const now = Date.parse('2026-03-02T12:00:00Z');
  assert.deepStrictEqual([0, MIN, 59 * MIN, 60 * MIN, 47 * 60 * MIN, 48 * 60 * MIN].map(p.age),
    ['just now', '1 minute ago', '59 minutes ago', '1 hour ago', '47 hours ago', '2 days ago']);
  assert.strictEqual(p.stamp('2026-03-01T09:05:00Z', now), '1 Mar 09:05 UTC');
  assert.strictEqual(p.stamp('2025-12-24T22:03:00Z', now), '24 Dec 2025 22:03 UTC');
  const c = col('x', now - MIN, 'auto', tabs(2));
  const key = (i) => h.tabKey(c.tabs[i]);
  assert.deepStrictEqual(p.pickerText(c, new Map([[key(0), true], [key(1), false]]), now), {
    label: '$(sync) 1 minute ago, 2 tabs',
    description: 'saved automatically, 2 Mar 11:59 UTC, 1 of 2 running',
    detail: 't0, t1 (not running)',
  });
  assert.strictEqual(p.pickerText(c, new Map(), now).description, 'saved automatically, 2 Mar 11:59 UTC, running state unknown');
  assert.strictEqual(p.restoredText(4, 4, 2, 0, []), 'Tmux Restore: restored 4 tabs, 2 of them as new empty sessions.');
  assert.strictEqual(p.restoredText(14, 0, 0, 14, []), 'Tmux Restore: all 14 tabs are already open.');
  assert.strictEqual(p.restoredText(3, 1, 0, 1, ['hq (already open)', 'x (unsafe characters)']),
    'Tmux Restore: restored 1 tab. Skipped 2: hq (already open), x (unsafe characters).');
});
