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

const element = {
  textContent: '',
  attributes: {},
  setAttribute(name, value) { this.attributes[name] = value; }
};
const context = {
  sheetsSyncStatus: { state: 'idle', message: 'not started' },
  document: { getElementById(id) { return id === 'sheets-sync-status' ? element : null; } },
  state: { settings: { lastSheetsSync: '2026-12-01T10:00:00.000Z', lastSheetsVerified: '' } },
  Date, Number
};
vm.createContext(context);
vm.runInContext(extractFunction('setSheetsSyncStatus') + '\n' + extractFunction('initialSheetsSyncStatus'), context);

function test(name, fn) {
  try { fn(); process.stdout.write('PASS ' + name + '\n'); }
  catch (e) { process.stderr.write('FAIL ' + name + ': ' + e.message + '\n'); process.exitCode = 1; }
}

test('status helper updates visible text, state, and accessible label', () => {
  context.setSheetsSyncStatus('syncing', 'Syncing reports to Google Sheets…');
  assert.equal(element.textContent, 'Syncing reports to Google Sheets…');
  assert.equal(element.attributes['data-state'], 'syncing');
  assert.equal(element.attributes['aria-label'], 'Google Sheets sync: Syncing reports to Google Sheets…');
});

test('initial status distinguishes a recorded attempt from a verified receipt', () => {
  context.initialSheetsSyncStatus();
  assert.equal(context.sheetsSyncStatus.state, 'idle');
  assert.match(context.sheetsSyncStatus.message, /^Last attempt /);
  assert.match(context.sheetsSyncStatus.message, /no saved verification receipt/);
});

test('missing timestamp displays an honest not-synced-yet state', () => {
  context.state.settings.lastSheetsSync = '';
  context.state.settings.lastSheetsVerified = '';
  context.initialSheetsSyncStatus();
  assert.equal(context.sheetsSyncStatus.state, 'idle');
  assert.equal(context.sheetsSyncStatus.message, 'Sheets not synced yet');
});

test('a verified receipt is shown as the last verified time', () => {
  context.state.settings.lastSheetsVerified = '2026-12-01T11:00:00.000Z';
  context.initialSheetsSyncStatus();
  assert.equal(context.sheetsSyncStatus.state, 'verified');
  assert.match(context.sheetsSyncStatus.message, /^Last verified /);
});


test('a newer attempt is shown without hiding the previous verified receipt', () => {
  context.state.settings.lastSheetsSync = '2026-12-01T12:00:00.000Z';
  context.state.settings.lastSheetsVerified = '2026-12-01T11:00:00.000Z';
  context.initialSheetsSyncStatus();
  assert.equal(context.sheetsSyncStatus.state, 'idle');
  assert.match(context.sheetsSyncStatus.message, /^Last attempt /);
  assert.match(context.sheetsSyncStatus.message, /last verified /);
  assert.match(context.sheetsSyncStatus.message, /no saved verification receipt for this attempt/);
});

test('toolbar exposes a live accessible sync-status element', () => {
  assert.match(source, /id="sheets-sync-status" role="status" aria-live="polite"/);
});

test('automatic sync exposes queued, syncing, verified, and exhausted-failure states', () => {
  assert.match(source, /setSheetsSyncStatus\('queued','Changes waiting to sync to Sheets'\)/);
  assert.match(source, /setSheetsSyncStatus\('syncing','Syncing reports to Google Sheets/);
  assert.match(source, /setSheetsSyncStatus\('verified','Google Sheets sync verified just now'\)/);
  assert.match(source, /setSheetsSyncStatus\('failed','Sheets sync failed after retries/);
});

test('manual sync attempts also publish a visible syncing state', () => {
  assert.match(source, /setSheetsSyncStatus\('syncing','Syncing reports to Google Sheets…'\);\s*if\(!silent\)toast\('Sending reports/);
  assert.match(source, /setSheetsSyncStatus\('failed','Google Sheets URL is not configured/);
});

test('verified receipt, not form submission, controls the success status', () => {
  assert.match(source, /receipt\.ok===true&&receipt\.verified===true/);
  assert.match(source, /setSheetsSyncStatus\('verified','Google Sheets verified '\+localTime\+/);
  assert.match(source, /recordSheetsSyncVerified\(receipt\.syncedAt\)/);
  assert.match(source, /setSheetsSyncStatus\('failed','Sheets sync failed: '\+String\(error\)\)/);
});
