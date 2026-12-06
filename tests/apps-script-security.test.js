'use strict';

// Focused security regression tests for the Google Apps Script endpoint (including underscored Apps Script helper names).
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');

const source = fs.readFileSync('google-apps-script/VFORGE_Sheets_Sync.gs', 'utf8');

// Sync Log archive maintenance must attempt protection for every archive tab
// and must retain source rows if any archive/protection step fails.
const archiveHelper = source.slice(
  source.indexOf('function archiveOldSyncLogs_(ss) {'),
  source.indexOf('\\nfunction rowCount_', source.indexOf('function archiveOldSyncLogs_(ss) {'))
);
assert.match(archiveHelper, /try \{[\s\S]*catch \(archiveErr\)[\s\S]*finally \{/,
  'each monthly archive batch must have independent failure handling and a finally block');
assert.match(archiveHelper, /finally \{[\s\S]*protectReportSheet_\(ss, archiveName\)/,
  'archive protection must be attempted even after a partial archive failure');
assert.match(archiveHelper, /if \(archiveFailures\.length\)[\s\S]*throw new Error/,
  'archive failures must stop source-row deletion');
assert.ok(archiveHelper.indexOf('if (archiveFailures.length)') < archiveHelper.indexOf('sh.deleteRows(2, archiveCount)'),
  'source log rows must only be deleted after all archive batches succeed');
function extract(name) {
  const start = source.indexOf('function ' + name + '(');
  assert.notEqual(start, -1, name + ' must exist');
  const end = source.indexOf('\nfunction ', start + 10);
  return source.slice(start, end < 0 ? source.length : end).trimEnd();
}
const protectionRuntime = {
  SpreadsheetApp: { ProtectionType: { SHEET: 'SHEET' } }
};
vm.createContext(protectionRuntime);
vm.runInContext(extract('removeVforgeProtection_'), protectionRuntime);
let attemptedProtectionRemovals = 0;
const protectedSheet = {
  getProtections: () => [
    {
      getDescription: () => 'VFORGE CRM - old protection',
      remove: () => { attemptedProtectionRemovals++; throw new Error('permission denied'); }
    },
    {
      getDescription: () => 'Other integration protection',
      remove: () => { throw new Error('must not remove another app protection'); }
    },
    {
      getDescription: () => 'VFORGE CRM - second protection',
      remove: () => { attemptedProtectionRemovals++; }
    }
  ]
};
assert.throws(
  () => protectionRuntime.removeVforgeProtection_(protectedSheet),
  /Could not remove 1 VFORGE sheet protection\\(s\\): VFORGE CRM - old protection: permission denied/,
  'protection removal failures must be surfaced instead of silently ignored'
);
assert.equal(attemptedProtectionRemovals, 2,
  'all matching VFORGE protections must be attempted even after one removal fails');

let configuredToken = 'a'.repeat(48);
const context = {
  PropertiesService: {
    getScriptProperties: () => ({ getProperty: key => key === 'VFORGE_SYNC_TOKEN' ? configuredToken : null })
  }
};
vm.createContext(context);
vm.runInContext(['constantTimeEquals_', 'safeSheetValue_', 'isValidRequestId_', 'requireSyncToken_'].map(extract).join('\n'), context);

assert.equal(context.isValidRequestId_('vforge_mih8abc_12345678'), true);
assert.equal(context.isValidRequestId_('vforge_mih8abc_a1'), true);
assert.equal(context.isValidRequestId_(''), false);
assert.equal(context.isValidRequestId_('missing-prefix_123'), false);
assert.equal(context.isValidRequestId_('vforge_bad id_123'), false);
assert.equal(context.isValidRequestId_('vforge_mih8abc_' + 'a'.repeat(65)), false);

// Receipt retention uses independent keys rather than a shared index, so
// concurrent writers cannot overwrite one another's index updates.
const receiptStore = {
  values: {},
  getProperty(key) { return this.values[key] || null; },
  getKeys() { return Object.keys(this.values); },
  setProperty(key, value) { this.values[key] = value; },
  deleteProperty(key) { delete this.values[key]; }
};
const receiptRuntime = {
  PropertiesService: { getScriptProperties: () => receiptStore },
  isValidRequestId_: context.isValidRequestId_
};
vm.createContext(receiptRuntime);
vm.runInContext(extract('cleanupReceiptProperties_'), receiptRuntime);
vm.runInContext(extract('storeReceipt_'), receiptRuntime);
receiptStore.setProperty('VFORGE_RECEIPT_KEYS', 'legacy index');
for (let i = 0; i < 102; i++) {
  const id = 'vforge_mih8abc_' + String(i).padStart(8, '0');
  receiptRuntime.storeReceipt_(id, {
    ok: true,
    syncedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString()
  });
}
const retainedReceiptIds = receiptStore.getKeys()
  .filter(key => key.indexOf('VFORGE_RECEIPT_') === 0 && key !== 'VFORGE_RECEIPT_KEYS')
  .sort();
assert.equal(retainedReceiptIds.length, 100, 'receipt retention must cap storage at 100 independent keys');
assert.equal(receiptStore.getProperty('VFORGE_RECEIPT_vforge_mih8abc_00000000'), null,
  'the oldest receipt must be pruned');
assert.notEqual(receiptStore.getProperty('VFORGE_RECEIPT_vforge_mih8abc_00000101'), null,
  'the newest receipt must be retained');
assert.equal(receiptStore.getProperty('VFORGE_RECEIPT_KEYS'), null,
  'legacy shared receipt index must be removed');
assert.equal(receiptRuntime.storeReceipt_('invalid-id', { ok: true }), undefined,
  'invalid request IDs must not create receipt properties');

// Once the receipt property is written, retention cleanup is best-effort. A
// cleanup failure must not make the caller treat the committed receipt as a
// failed sync and roll back already verified report data.
const cleanupFailureStore = {
  values: {},
  getProperty(key) { return this.values[key] || null; },
  getKeys() { return Object.keys(this.values); },
  setProperty(key, value) { this.values[key] = value; },
  deleteProperty() { throw new Error('simulated retention cleanup failure'); }
};
const cleanupFailureRuntime = {
  PropertiesService: { getScriptProperties: () => cleanupFailureStore },
  isValidRequestId_: context.isValidRequestId_,
  cleanupReceiptProperties_: () => { throw new Error('simulated retention cleanup failure'); },
  Logger: { log: message => { cleanupFailureRuntime.cleanupLog = message; } }
};
vm.createContext(cleanupFailureRuntime);
vm.runInContext(extract('storeReceipt_'), cleanupFailureRuntime);
const committedReceiptId = 'vforge_mih8abc_ffffffffffffffffffffffffffffffff';
assert.doesNotThrow(() => cleanupFailureRuntime.storeReceipt_(committedReceiptId, {
  ok: true, syncedAt: new Date().toISOString()
}), 'retention cleanup failure must not invalidate a stored receipt');
assert.ok(cleanupFailureStore.getProperty('VFORGE_RECEIPT_' + committedReceiptId),
  'receipt must remain available after retention cleanup failure');
assert.match(cleanupFailureRuntime.cleanupLog, /Receipt retention cleanup failed/,
  'cleanup failure must be logged for diagnostics');

assert.equal(context.constantTimeEquals_('secret', 'secret'), true);
assert.equal(context.constantTimeEquals_('secret', 'secreu'), false);
assert.equal(context.constantTimeEquals_('secret', 'secret-long'), false);

for (const input of ['=IMPORTXML("https://attacker.invalid","//x")', '   =1+1', '+cmd|/C calc', '-1+1', '@SUM(A1:A2)']) {
  assert.equal(context.safeSheetValue_(input), "'" + input, 'formula-like text must be neutralized');
}
assert.equal(context.safeSheetValue_('ordinary product'), 'ordinary product');
assert.equal(context.safeSheetValue_(-125.5), -125.5, 'numeric negatives remain numeric');

// Report signature checkpoints are stored as one JSON property so a failed
// checkpoint cannot leave only some report tabs marked as current.
const signatureStore = {};
const signatureContext = {
  VFORGE_REPORTS: [{ key: 'filament' }, { key: 'products' }],
  PropertiesService: {
    getScriptProperties: () => ({
      getProperty: key => Object.prototype.hasOwnProperty.call(signatureStore, key) ? signatureStore[key] : null,
      setProperty: (key, value) => { signatureStore[key] = value; },
      deleteProperty: key => { delete signatureStore[key]; }
    })
  },
  reportSignature_: rows => 'sig:' + JSON.stringify(rows),
  JSON, Object
};
vm.createContext(signatureContext);
vm.runInContext(['readReportSignatures_', 'getChangedReports_', 'rememberReportSignatures_'].map(extract).join('\n'), signatureContext);
const signatureData = { filament: [{ id: 'f1' }], products: [{ id: 'p1' }] };
assert.equal(signatureContext.getChangedReports_(signatureData).length, 2);
signatureContext.rememberReportSignatures_(signatureData, signatureContext.VFORGE_REPORTS);
assert.deepEqual(Object.keys(signatureStore), ['VFORGE_REPORT_SIGNATURES']);
assert.ok(signatureStore.VFORGE_REPORT_SIGNATURES, 'all signatures must be stored in the single checkpoint property');
assert.equal(signatureContext.getChangedReports_(signatureData).length, 0);
const beforeFailedCheckpoint = signatureStore.VFORGE_REPORT_SIGNATURES;
signatureContext.PropertiesService.getScriptProperties = () => ({
  getProperty: key => signatureStore[key] || null,
  setProperty: () => { throw new Error('simulated property write failure'); }
});
assert.throws(() => signatureContext.rememberReportSignatures_({
  filament: [{ id: 'f2' }], products: [{ id: 'p2' }]
}, signatureContext.VFORGE_REPORTS), /simulated property write failure/);
assert.equal(signatureStore.VFORGE_REPORT_SIGNATURES, beforeFailedCheckpoint,
  'failed atomic checkpoint must leave the previous complete signature map intact');
const checkpointProps = {
  setProperty(key, value) { signatureStore[key] = value; },
  deleteProperty(key) { delete signatureStore[key]; }
};
vm.runInContext(extract('restoreReportSignatureCheckpoint_'), signatureContext);
signatureContext.restoreReportSignatureCheckpoint_(checkpointProps, beforeFailedCheckpoint);
assert.equal(signatureStore.VFORGE_REPORT_SIGNATURES, beforeFailedCheckpoint,
  'failed sync rollback must restore the previous signature checkpoint');
signatureContext.restoreReportSignatureCheckpoint_(checkpointProps, null);
assert.equal(Object.prototype.hasOwnProperty.call(signatureStore, 'VFORGE_REPORT_SIGNATURES'), false,
  'rollback must remove a checkpoint that did not exist before the sync');

assert.throws(() => context.requireSyncToken_('wrong'), /Unauthorized/);
assert.doesNotThrow(() => context.requireSyncToken_(configuredToken));
configuredToken = '';
assert.throws(() => context.requireSyncToken_('anything'), /not configured securely/);

const doPostStart = source.indexOf('function doPost(e)');
const doPostEnd = source.indexOf('\nfunction snapshotReportSheets_', doPostStart);
const doPostSource = source.slice(doPostStart, doPostEnd);
assert.ok(doPostSource.indexOf('isValidRequestId_(data.requestId)') < doPostSource.indexOf('requireSyncToken_(data.authToken)'),
  'POST must validate bounded request IDs before authentication and persistent access');
assert.ok(doPostSource.indexOf('requireSyncToken_(data.authToken)') < doPostSource.indexOf('validatePayload_(data)'),
  'POST must authenticate before row-by-row payload validation');
assert.ok(doPostSource.indexOf('isValidRequestId_(data.requestId)') < doPostSource.indexOf('SpreadsheetApp.openById'),
  'invalid request IDs must be rejected before opening the spreadsheet');
assert.ok(doPostSource.indexOf('requireSyncToken_(data.authToken)') < doPostSource.indexOf('SpreadsheetApp.openById'),
  'unauthorized requests must be rejected before opening the spreadsheet');

assert.match(doPostSource, /try \{\s*storeReceipt_\(data && data\.requestId, preLockFailure\);\s*\} catch \(receiptErr\)/,
  'pre-lock receipt storage failures must not prevent a safe response');
assert.ok(
  doPostSource.indexOf('Could not store pre-lock failure receipt') < doPostSource.indexOf('return json_(preLockFailure)'),
  'pre-lock receipt storage errors must be logged before returning'
);
assert.match(doPostSource, /try \{\s*storeReceipt_\(data && data\.requestId, failureReceipt\);\s*\} catch \(receiptErr\)/,
  'locked failure receipt storage must be isolated from Sync Log handling');
assert.ok(
  doPostSource.indexOf('Could not store failure receipt') < doPostSource.indexOf('writeSyncLog_(ss, data || {}, failureReceipt, message)'),
  'Sync Log handling must continue after failure receipt storage errors'
);
assert.match(doPostSource, /if \(!authChecked\) return json_\(/,
  'unauthenticated requests must return without entering the failure-log spreadsheet path');
assert.ok(doPostSource.indexOf('snapshotReportSheets_(ss, changedReports, data)') < doPostSource.indexOf('writeReport_(ss'),
  'all report tabs must be snapshotted before the first report write');
assert.match(doPostSource, /restoreReportSheets_\(ss, reportBackup, changedReports\)/,
  'a failed report write or verification must trigger rollback');
const rollbackCallIndex = doPostSource.indexOf('restoreReportSheets_(ss, reportBackup, changedReports)');
const rollbackFlushIndex = doPostSource.indexOf('SpreadsheetApp.flush()', rollbackCallIndex);
const rollbackFailureCheckIndex = doPostSource.indexOf('if (rollbackError)', rollbackCallIndex);
assert.ok(rollbackFlushIndex > rollbackCallIndex && rollbackFailureCheckIndex > rollbackFlushIndex,
  'rollback changes must be flushed even when per-tab restoration reports failures');
assert.ok(
  doPostSource.indexOf('protectReportSheet_(ss, report.name)') < doPostSource.indexOf('writeSyncLog_(ss, data, receipt, \'\')'),
  'report tabs must be protected before a successful Sync Log row is recorded'
);
assert.ok(
  doPostSource.indexOf('storeReceipt_(data.requestId, receipt)') < doPostSource.indexOf('writeSyncLog_(ss, data, receipt, \'\')'),
  'the success receipt must be committed before ancillary Sync Log work so receipt failure can roll back without a false success row'
);
const logWriteCatch = doPostSource.indexOf('} catch (logErr)', doPostSource.indexOf('var logResult'));
const syncLogProtect = doPostSource.indexOf("protectReportSheet_(ss, 'Sync Log')", logWriteCatch);
const protectCatch = doPostSource.indexOf('} catch (protectErr)', syncLogProtect);
assert.ok(logWriteCatch >= 0 && syncLogProtect > logWriteCatch && protectCatch > syncLogProtect,
  'Sync Log protection must be attempted separately even when writing or archiving fails');
assert.match(source, /if \(!isValidRequestId_\(params\.receipt\)\)/,
  'receipt polling must reject malformed IDs before Script Properties lookup');
assert.match(source, /function snapshotReportSheets_\(ss, reports, data\)/,
  'report snapshot helper must exist');
assert.match(source, /function restoreReportSheets_\(ss, backup, reports\)/,
  'report rollback helper must exist');

// Exercise the snapshot/restore helpers against a small in-memory Sheets mock.
// These assertions verify actual restored values, formulas, frozen rows,
// column widths, header font weights and removal of newly created tabs.
function makeSheet(name, values, formulas, frozenRows) {
  const sheet = {
    name, values: values.map(row => row.slice()), formulas: formulas.map(row => row.slice()),
    frozenRows: frozenRows || 0, widths: [120, 140, 160, 180, 200], headerFontWeights: ['bold', 'normal', 'normal', 'normal', 'normal']
  };
  sheet.getRange = (row, col, rows, cols) => makeRange(sheet, row, col, rows, cols);
  sheet.getDataRange = () => makeRange(sheet, 1, 1,
    Math.max(1, sheet.values.length), Math.max(1, ...sheet.values.map(row => row.length)));
  sheet.getLastRow = () => sheet.values.reduce((last, row, i) => row.some(v => v !== '' && v != null) ? i + 1 : last, 0);
  sheet.getLastColumn = () => Math.max(0, ...sheet.values.map(row => row.reduce((last, v, i) => v !== '' && v != null ? i + 1 : last, 0)));
  sheet.getFrozenRows = () => sheet.frozenRows;
  sheet.setFrozenRows = n => { sheet.frozenRows = n; };
  sheet.getColumnWidth = c => sheet.widths[c - 1] || 100;
  sheet.setColumnWidth = (c, width) => { sheet.widths[c - 1] = width; };
  sheet.getProtections = () => [];
  return sheet;
}
function makeRange(sheet, row, col, rows, cols) {
  return {
    getNumRows: () => rows,
    getNumColumns: () => cols,
    getValues: () => Array.from({length: rows}, (_, r) => Array.from({length: cols}, (_, c) => (sheet.values[row - 1 + r] || [])[col - 1 + c] ?? '')),
    getFormulas: () => Array.from({length: rows}, (_, r) => Array.from({length: cols}, (_, c) => (sheet.formulas[row - 1 + r] || [])[col - 1 + c] ?? '')),
    getFontWeights: () => Array.from({length: rows}, (_, r) => Array.from({length: cols}, (_, c) => row - 1 + r === 0 ? (sheet.headerFontWeights[col - 1 + c] || 'normal') : 'normal')),
    setFontWeights: matrix => matrix.forEach((line, r) => line.forEach((weight, c) => { if (row - 1 + r === 0) sheet.headerFontWeights[col - 1 + c] = weight; })),
    setValues: matrix => {
      if (sheet.failNextSetValues) {
        sheet.failNextSetValues = false;
        throw new Error('simulated setValues failure');
      }
      matrix.forEach((line, r) => {
      const targetRow = row - 1 + r;
      while (sheet.values.length <= targetRow) sheet.values.push([]);
      while (sheet.formulas.length <= targetRow) sheet.formulas.push([]);
      line.forEach((value, c) => { sheet.values[targetRow][col - 1 + c] = value; });
      });
    },
    clearContent: () => {
      for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
        const rr = row - 1 + r, cc = col - 1 + c;
        if (sheet.values[rr]) sheet.values[rr][cc] = '';
        if (sheet.formulas[rr]) sheet.formulas[rr][cc] = '';
      }
    },
    setFormula: formula => {
      const rr = row - 1, cc = col - 1;
      while (sheet.formulas.length <= rr) sheet.formulas.push([]);
      while (sheet.values.length <= rr) sheet.values.push([]);
      sheet.formulas[rr][cc] = formula;
    }
  };
}
const sheetNames = ['Filament Report', 'Product Report', 'Sales Report', 'Customer Report', 'Wastage Report', 'Branch Transfers', 'Consumables Report'];
const sheets = {};
sheets['Filament Report'] = makeSheet('Filament Report',
  [['Filament', 'Used'], ['PLA', 42], ['ABS', 18]],
  [['', ''], ['', ''], ['', '']], 1);
sheets['Product Report'] = makeSheet('Product Report',
  [['Product', 'Formula'], ['Lamp', 84]],
  [['', ''], ['', '=SUM(40,44)']], 1);
const spreadsheet = {
  getSheetByName: name => sheets[name] || null,
  insertSheet: name => (sheets[name] = makeSheet(name, [['']], [['']], 0)),
  deleteSheet: sheet => { delete sheets[sheet.name]; }
};
const protectedTabs = [];
const runtime = {
  VFORGE_REPORTS: sheetNames.map((name, i) => ({name, key: 'k' + i})),
  removeVforgeProtection_: () => {},
  protectReportSheet_: (ss, name) => { protectedTabs.push(name); }
};
vm.createContext(runtime);
vm.runInContext([extract('snapshotReportSheets_'), extract('restoreReportSheets_')].join('\n'), runtime);
const before = runtime.snapshotReportSheets_(spreadsheet, runtime.VFORGE_REPORTS, {
  k0: [{ a: 1, b: 2, c: 3, d: 4 }], k1: [{ a: 1, b: 2 }]
});
sheets['Filament Report'].widths[0] = 333;
sheets['Filament Report'].widths[1] = 444;
sheets['Filament Report'].widths[2] = 555;
sheets['Filament Report'].headerFontWeights = ['normal', 'bold', 'bold'];
sheets['Filament Report'].values = [['Overwritten'], ['New data']];
sheets['Filament Report'].formulas = [[''], ['']];
sheets['Filament Report'].frozenRows = 0;
sheets['Product Report'].values = [['Damaged']];
sheets['Product Report'].formulas = [['']];
sheets['Product Report'].frozenRows = 0;
sheets['Sales Report'] = makeSheet('Sales Report', [['New tab']], [['']], 0);
runtime.restoreReportSheets_(spreadsheet, before);
assert.deepEqual(sheets['Filament Report'].values, [['Filament', 'Used'], ['PLA', 42], ['ABS', 18]]);
assert.equal(sheets['Filament Report'].frozenRows, 1);
assert.deepEqual(sheets['Filament Report'].widths.slice(0, 3), [120, 140, 160], 'rollback must restore widths including newly written columns');
assert.deepEqual(sheets['Filament Report'].headerFontWeights.slice(0, 3), ['bold', 'normal', 'normal'], 'rollback must restore original header font weights');
assert.deepEqual(sheets['Product Report'].values, [['Product', 'Formula'], ['Lamp', 84]]);
assert.equal(sheets['Product Report'].formulas[1][1], '=SUM(40,44)');
assert.equal(sheets['Product Report'].frozenRows, 1);
assert.equal(spreadsheet.getSheetByName('Sales Report'), null, 'rollback must remove a report tab created during the failed write');

// A failure restoring one tab must not prevent later tabs from being restored.
const partialSheets = {
  'Filament Report': makeSheet('Filament Report', [['Old filament'], ['PLA']], [[''], ['']], 1),
  'Product Report': makeSheet('Product Report', [['Old product'], ['Lamp']], [[''], ['']], 1)
};
const partialSpreadsheet = {
  getSheetByName: name => partialSheets[name] || null,
  insertSheet: name => (partialSheets[name] = makeSheet(name, [['']], [['']], 0)),
  deleteSheet: sheet => { delete partialSheets[sheet.name]; }
};
const partialReports = [
  { name: 'Filament Report', key: 'filament' },
  { name: 'Product Report', key: 'products' }
];
const partialBackup = runtime.snapshotReportSheets_(partialSpreadsheet, partialReports, {
  filament: [{ a: 1, b: 2 }], products: [{ a: 1, b: 2 }]
});
partialSheets['Filament Report'].values = [['Damaged filament']];
partialSheets['Product Report'].values = [['Damaged product']];
partialSheets['Product Report'].formulas = [['']];
partialSheets['Filament Report'].failNextSetValues = true;
assert.throws(
  () => runtime.restoreReportSheets_(partialSpreadsheet, partialBackup, partialReports),
  /Rollback failed for 1 report tab\(s\): Filament Report: simulated setValues failure/,
  'rollback should report the failed tab after attempting every report'
);
assert.deepEqual(partialSheets['Product Report'].values, [['Old product'], ['Lamp']],
  'a failed restoration on one tab must not block restoration of subsequent tabs');
assert.ok(protectedTabs.indexOf('Filament Report') !== -1,
  'a report tab must be re-protected even when its content restoration fails');
assert.ok(protectedTabs.indexOf('Product Report') !== -1,
  'successfully restored report tabs must also be re-protected');

process.stdout.write('PASS Apps Script endpoint requires configured token before spreadsheet access\n');
process.stdout.write('PASS formula-like strings are neutralized while numeric values remain numeric\n');
process.stdout.write('PASS report rollback restores original values, formulas and frozen headers, and removes newly created tabs\n');

assert.match(source, /function getChangedReports_\(data\)/,
  'incremental report change detection must exist');
assert.match(source, /function rememberReportSignatures_\(data, reports\)/,
  'successful report signatures must be persisted');
assert.ok(doPostSource.indexOf('getChangedReports_(data)') < doPostSource.indexOf('snapshotReportSheets_(ss, changedReports, data)'),
  'changed reports must be identified before taking backups');
assert.match(doPostSource, /changedReports\.forEach\(function\(report\)\s*\{\s*writeReport_/,
  'only changed report tabs may be rewritten');
assert.match(doPostSource, /restoreReportSheets_\(ss, reportBackup, changedReports\)/,
  'rollback must be limited to the report tabs touched by this request');
