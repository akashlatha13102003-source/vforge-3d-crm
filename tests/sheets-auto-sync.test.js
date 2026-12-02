'use strict';

const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const source = fs.readFileSync('index.html', 'utf8');

function extractFunction(name) {
  const start = source.indexOf('function ' + name + '(');
  assert.notEqual(start, -1, 'function ' + name + ' must exist');
  const end = source.indexOf('\nfunction ', start + 10);
  assert.notEqual(end, -1, 'function ' + name + ' must have a closing boundary');
  return source.slice(start, end).trimEnd();
}

const declarations = [
  'shouldAutoSyncCollection',
  'onDocs'
].map(extractFunction).join('\n');

const queued = [];
let renders = 0;
const context = {
  COLS: ['marketing', 'sales', 'settings'],
  DEFAULT_RATE: 8,
  SHEETS_SYNC_COLLECTIONS: ['filaments', 'printers', 'products', 'customers', 'sales', 'wastage', 'transfers', 'supplies', 'marketing'],
  collectionSignatures: {},
  state: {
    marketing: [], sales: [],
    settings: { currency: 'INR' },
    loaded: {}, ready: true
  },
  ver: 0,
  queueAutoSheetsSync: (reason) => queued.push(reason),
  renderContent: () => { renders++; },
  setStamp: () => {},
  Date, JSON
};
vm.createContext(context);
vm.runInContext(declarations, context);

function test(name, fn) {
  try {
    const result = fn();
    if (result && typeof result.then === 'function') {
      result.then(() => process.stdout.write('PASS ' + name + '\n'), e => {
        process.stderr.write('FAIL ' + name + ': ' + e.message + '\n');
        process.exitCode = 1;
      });
      return;
    }
    process.stdout.write('PASS ' + name + '\n');
  } catch (e) {
    process.stderr.write('FAIL ' + name + ': ' + e.message + '\n');
    process.exitCode = 1;
  }
}

test('Marketing is included in automatic Google Sheets sync coverage', () => {
  assert.equal(context.shouldAutoSyncCollection('marketing'), true);
  assert.equal(context.shouldAutoSyncCollection('sales'), true);
  assert.equal(context.shouldAutoSyncCollection('settings'), false);
});

test('first live snapshot establishes a baseline without triggering a redundant sync', () => {
  context.onDocs('marketing', [{ id: 'm1', quantity: 1 }], true);
  assert.deepEqual(queued, []);
});

test('identical live polling snapshots do not re-render or queue duplicate syncs', () => {
  const before = renders;
  context.onDocs('marketing', [{ id: 'm1', quantity: 1 }], true);
  assert.equal(renders, before);
  assert.deepEqual(queued, []);
});

test('changed remote Marketing snapshot queues a Google Sheets sync', () => {
  context.onDocs('marketing', [{ id: 'm1', quantity: 2 }], true);
  assert.deepEqual(queued, ['remote:marketing']);
});

test('remote report collection changes queue sync while settings changes do not', () => {
  context.onDocs('sales', [{ id: 's1', total: 90 }], true);
  context.onDocs('sales', [{ id: 's1', total: 100 }], true);
  context.onDocs('settings', [{ id: 'main', currency: 'INR' }], true);
  assert.deepEqual(queued, ['remote:marketing', 'remote:sales']);
});

test('local save refresh snapshots update the baseline without double-queuing', () => {
  context.onDocs('marketing', [{ id: 'm1', quantity: 3 }], false);
  const count = queued.length;
  context.onDocs('marketing', [{ id: 'm1', quantity: 3 }], true);
  assert.equal(queued.length, count);
});

test('manual Sheets sync uses the shared in-flight lock and queues behind automatic sync', async () => {
  let resolveSync;
  let syncCalls = 0;
  const queueCalls = [];
  const statusCalls = [];
  const manualContext = {
    autoSheetsBusy: true,
    autoSheetsQueued: false,
    autoSheetsTimer: null,
    syncGoogleSheets: () => { syncCalls++; return new Promise(resolve => { resolveSync = resolve; }); },
    setSheetsSyncStatus: (state, message) => statusCalls.push({ state, message }),
    toast: () => {},
    clearTimeout: () => {},
    queueAutoSheetsSync: reason => queueCalls.push(reason),
    Promise
  };
  vm.createContext(manualContext);
  vm.runInContext(extractFunction('manualSyncGoogleSheets'), manualContext);
  const queuedResult = await manualContext.manualSyncGoogleSheets();
  assert.equal(queuedResult, false);
  assert.equal(syncCalls, 0);
  assert.equal(manualContext.autoSheetsQueued, true);
  assert.equal(statusCalls[0].state, 'queued');

  manualContext.autoSheetsBusy = false;
  manualContext.autoSheetsQueued = false;
  const pending = manualContext.manualSyncGoogleSheets();
  assert.equal(syncCalls, 1);
  assert.equal(manualContext.autoSheetsBusy, true);
  resolveSync({ ok: true });
  const receipt = await pending;
  assert.deepEqual(receipt, { ok: true });
  assert.equal(manualContext.autoSheetsBusy, false);
});

test('boot routes subscription snapshots through remote-change detection', () => {
  assert.match(source, /backend\.subscribe\(c,function\(docs\)\{onDocs\(c,docs,true\);\}/);
});
