/**
 * VFORGE 3D CRM -> Google Sheets (diagnostic + verified writer)
 *
 * Deploy as Web App:
 *   Execute as: Me
 *   Who has access: Anyone (or the access setting already used by the CRM)
 *
 * This script targets the VFORGE spreadsheet explicitly. It preserves report
 * tabs and Sync Log history, validates the full payload before writing, and
 * records both successful and failed sync attempts.
 */

var VFORGE_SPREADSHEET_ID = '1SlJfFSk5w3Zf_jrgV2L9YpZL8uza3rGxqpdP6EBkaBM';
var VFORGE_REPORTS = [
  { name: 'Filament Report', key: 'filament' },
  { name: 'Product Report', key: 'products' },
  { name: 'Sales Report', key: 'sales' },
  { name: 'Customer Report', key: 'customers' },
  { name: 'Wastage Report', key: 'wastage' },
  { name: 'Branch Transfers', key: 'branchTransfers' },
  { name: 'Consumables Report', key: 'consumables' }
];

function doGet(e) {
  // JSONP receipt polling lets the CRM confirm a cross-origin POST without
  // relying on opaque sendBeacon/no-cors responses.
  var params = e && e.parameter ? e.parameter : {};
  if (params.receipt) {
    if (!isValidRequestId_(params.receipt)) {
      return json_({ ok: false, error: 'Invalid receipt request ID' });
    }
    var receipt = readReceipt_(params.receipt);
    var callback = String(params.callback || '');
    if (!/^[A-Za-z_$][0-9A-Za-z_$]*$/.test(callback)) {
      return json_({ ok: false, error: 'Invalid receipt callback name' });
    }
    var body = callback + '(' + JSON.stringify(receipt || {
      ok: false, pending: true, requestId: params.receipt
    }) + ');';
    return ContentService.createTextOutput(body)
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }

  // This public diagnostic only confirms that the web app is responding.
  // Spreadsheet access is verified by the authenticated POST and final receipt.
  return json_({
    ok: true,
    message: 'VFORGE 3D CRM sync endpoint is running'
  });
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  var lockAcquired = false;
  var data = null;
  var ss = null;
  var counts = {};
  var authChecked = false;
  var reportBackup = null;
  var changedReports = [];
  var syncStartedAt = Date.now();
  var phaseStartedAt = syncStartedAt;
  var syncTimings = {};
  var previousSignatureCheckpoint = null;
  var signatureCheckpointCaptured = false;

  try {
    var raw = e && e.parameter ? e.parameter.payload : null;
    if (!raw && e && e.postData) {
      raw = e.postData.contents;
      // Fallback for form-urlencoded bodies if Apps Script did not populate e.parameter.
      if (raw && raw.indexOf('payload=') === 0) {
        raw = decodeURIComponent(raw.substring(8).replace(/\\+/g, '%20'));
      }
    }
    if (!raw) throw new Error('Missing payload');

    // URLSearchParams posts payload as a form parameter. Also accept raw JSON.
    if (typeof raw !== 'string') throw new Error('Payload must be a JSON string');
    data = JSON.parse(raw);
    // Check only the minimum object shape needed to read the credential before
    // doing row-by-row validation on an unauthenticated request.
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('Payload must be a JSON object');
    }
    // Validate the receipt key before authentication or any persistent access.
    // This keeps malformed/oversized IDs out of Script Properties and receipt lookups.
    if (!isValidRequestId_(data.requestId)) {
      throw new Error('Missing or invalid sync request ID');
    }
    requireSyncToken_(data.authToken);
    authChecked = true;
    validatePayload_(data);
    syncTimings.validationMs = Date.now() - phaseStartedAt;
    phaseStartedAt = Date.now();

    // Authenticate before taking the global script lock. Otherwise repeated
    // unauthenticated requests can occupy the lock and delay legitimate syncs.
    lock.waitLock(30000);
    lockAcquired = true;
    var signatureProps = PropertiesService.getScriptProperties();
    previousSignatureCheckpoint = signatureProps.getProperty('VFORGE_REPORT_SIGNATURES');
    signatureCheckpointCaptured = true;
    syncTimings.lockWaitMs = Date.now() - phaseStartedAt;
    phaseStartedAt = Date.now();

    changedReports = getChangedReports_(data);
    ss = SpreadsheetApp.openById(VFORGE_SPREADSHEET_ID);
    if (ss.getId() !== VFORGE_SPREADSHEET_ID) {
      throw new Error('Spreadsheet ID mismatch. Refusing to write to an unexpected file.');
    }
    syncTimings.openSpreadsheetMs = Date.now() - phaseStartedAt;
    phaseStartedAt = Date.now();

    // Capture every report tab before the first write. Google Sheets has no
    // multi-tab transaction, so a later failure must restore earlier tabs.
    reportBackup = snapshotReportSheets_(ss, changedReports, data);
    syncTimings.snapshotMs = Date.now() - phaseStartedAt;
    phaseStartedAt = Date.now();

    VFORGE_REPORTS.forEach(function(report) {
      counts[report.key] = data[report.key].length;
    });
    Logger.log('VFORGE sync received: ' + JSON.stringify({
      spreadsheetId: ss.getId(),
      syncedAt: data.syncedAt || '',
      rows: counts
    }));

    // Validate the complete payload before touching any report tab.
    changedReports.forEach(function(report) {
      writeReport_(ss, report.name, data[report.key]);
    });
    SpreadsheetApp.flush();
    syncTimings.writeMs = Date.now() - phaseStartedAt;
    phaseStartedAt = Date.now();

    // Verify the written data row counts on every report tab.
    changedReports.forEach(function(report) {
      var sh = ss.getSheetByName(report.name);
      if (!sh) throw new Error('Missing report sheet after write: ' + report.name);
      var expected = data[report.key].length;
      var actual = expected === 0 ? 0 : Math.max(0, sh.getLastRow() - 1);
      if (actual !== expected) {
        throw new Error('Verification failed for ' + report.name +
          ': expected ' + expected + ' rows, found ' + actual);
      }
    });
    SpreadsheetApp.flush();
    syncTimings.verificationMs = Date.now() - phaseStartedAt;
    phaseStartedAt = Date.now();

    var receipt = {
      ok: true,
      requestId: data.requestId || '',
      verified: true,
      syncedAt: new Date().toISOString(),
      crmTimestamp: data.syncedAt || '',
      filamentRows: counts.filament,
      productRows: counts.products,
      salesRows: counts.sales,
      customerRows: counts.customers,
      wastageRows: counts.wastage,
      branchTransferRows: counts.branchTransfers,
      consumablesRows: counts.consumables
    };

    // Protect the verified report tabs before recording a successful Sync Log
    // entry. A report-protection failure must roll back the reports without
    // leaving behind a misleading "Verified" log row.
    changedReports.forEach(function(report) {
      protectReportSheet_(ss, report.name);
    });
    SpreadsheetApp.flush();
    syncTimings.protectionMs = Date.now() - phaseStartedAt;
    phaseStartedAt = Date.now();
    rememberReportSignatures_(data, changedReports);
    syncTimings.signatureCheckpointMs = Date.now() - phaseStartedAt;
    phaseStartedAt = Date.now();

    // Persist the success receipt before the ancillary Sync Log work. Receipt
    // storage is the browser's verification commit point; if it fails, the
    // catch path can still roll back without leaving a false successful log row.
    // Sync Log maintenance remains best-effort after this point.
    storeReceipt_(data.requestId, receipt);

    // Sync Log maintenance is ancillary to the verified report write. If its
    // append, archive, or protection fails, preserve the verified reports and
    // surface a warning rather than rolling back good report data.
    var logResult = { recorded: false, reason: '' };
    try {
      logResult = writeSyncLog_(ss, data, receipt, '');
      archiveOldSyncLogs_(ss);
    } catch (logErr) {
      receipt.syncLogWarning = String(logErr && logErr.stack ? logErr.stack : logErr);
      Logger.log('Reports verified, but Sync Log writing or archiving needs attention: ' +
        receipt.syncLogWarning);
    }
    // writeSyncLog_ removes the CRM protection before editing. Always make a
    // separate protection attempt, even if append/archive work failed midway.
    try {
      protectReportSheet_(ss, 'Sync Log');
      SpreadsheetApp.flush();
    } catch (protectErr) {
      var protectionWarning = String(protectErr && protectErr.stack ? protectErr.stack : protectErr);
      receipt.syncLogWarning = (receipt.syncLogWarning ? receipt.syncLogWarning + '\\n' : '') +
        'Sync Log protection failed: ' + protectionWarning;
      Logger.log('Reports verified, but Sync Log protection needs attention: ' +
        protectionWarning);
    }
    syncTimings.logMaintenanceMs = Date.now() - phaseStartedAt;
    syncTimings.totalMs = Date.now() - syncStartedAt;
    receipt.syncTimingsMs = syncTimings;
    Logger.log('VFORGE SYNC TIMINGS: ' + JSON.stringify(syncTimings));

    // The success receipt was committed before ancillary Sync Log maintenance.

    Logger.log('VFORGE sync verified: ' + JSON.stringify(receipt));
    return json_(receipt);

  } catch (err) {
    var message = String(err && err.stack ? err.stack : err);
    syncTimings.totalMs = Date.now() - syncStartedAt;
    Logger.log('VFORGE SYNC TIMINGS (failed): ' + JSON.stringify(syncTimings));
    Logger.log('VFORGE SYNC FAILED: ' + message);
    // Reject unauthenticated requests without opening the spreadsheet, storing
    // a receipt, or allowing arbitrary callers to create failure-log entries.
    if (!authChecked) return json_({ ok: false, verified: false, error: message });

    // Validation or lock-timeout failures happen before this request owns the
    // global lock. Do not write to the spreadsheet or Sync Log concurrently
    // with the active sync; publish a safe receipt and let the next attempt run.
    if (!lockAcquired) {
      var preLockFailure = {
        ok: false,
        verified: false,
        requestId: data && data.requestId || '',
        syncedAt: new Date().toISOString(),
        error: 'Sync could not start safely. Check the CRM settings and try again.'
      };
      try {
        storeReceipt_(data && data.requestId, preLockFailure);
      } catch (receiptErr) {
        // Receipt storage is best-effort before the lock: never let it block
        // the safe response or cause an unlocked spreadsheet write.
        Logger.log('Could not store pre-lock failure receipt: ' +
          String(receiptErr && receiptErr.stack ? receiptErr.stack : receiptErr));
      }
      return json_(preLockFailure);
    }

    // Google Sheets cannot commit multiple tab writes atomically. Restore the
    // previous report contents if any report write/verification step failed.
    if (reportBackup && ss) {
      var rollbackError = null;
      try {
        restoreReportSheets_(ss, reportBackup, changedReports);
      } catch (rollbackErr) {
        rollbackError = rollbackErr;
      }
      // Flush even when the rollback helper reports per-tab failures: it has
      // still attempted the remaining tabs, and those successful restores
      // must be committed before failure handling continues.
      try {
        SpreadsheetApp.flush();
      } catch (flushErr) {
        Logger.log('VFORGE REPORT ROLLBACK FLUSH FAILED: ' +
          String(flushErr && flushErr.stack ? flushErr.stack : flushErr));
        message += '\\nReport rollback flush also failed: ' + String(flushErr);
      }
      if (rollbackError) {
        Logger.log('VFORGE REPORT ROLLBACK FAILED: ' +
          String(rollbackError && rollbackError.stack ? rollbackError.stack : rollbackError));
        message += '\\nReport rollback also failed: ' + String(rollbackError);
      }
    }

    // If the signature checkpoint advanced but a later step failed, restore
    // its exact previous value so the next sync cannot skip rolled-back tabs.
    if (signatureCheckpointCaptured) {
      try {
        restoreReportSignatureCheckpoint_(
          PropertiesService.getScriptProperties(),
          previousSignatureCheckpoint
        );
      } catch (signatureErr) {
        Logger.log('VFORGE SIGNATURE CHECKPOINT RESTORE FAILED: ' +
          String(signatureErr && signatureErr.stack ? signatureErr.stack : signatureErr));
        message += '\\nSignature checkpoint restore also failed: ' + String(signatureErr);
      }
    }

    // Record failures in the target spreadsheet too. This prevents a failed
    // sync from disappearing simply because Apps Script reports "Completed".
    var failureReceipt = {
      ok: false,
      verified: false,
      requestId: data && data.requestId || '',
      syncedAt: new Date().toISOString(),
      // Keep detailed diagnostics in the protected Sync Log and Apps Script
      // execution log; the public JSONP receipt should reveal no stack trace.
      error: 'Sync failed. Open the Google Sheets Sync Log for details.',
    };
    try {
      storeReceipt_(data && data.requestId, failureReceipt);
    } catch (receiptErr) {
      // Receipt persistence must not prevent the independent Sync Log attempt.
      Logger.log('Could not store failure receipt: ' +
        String(receiptErr && receiptErr.stack ? receiptErr.stack : receiptErr));
      message += '\\nFailure receipt storage also failed: ' + String(receiptErr);
    }

    try {
      if (!ss) ss = SpreadsheetApp.openById(VFORGE_SPREADSHEET_ID);
      writeSyncLog_(ss, data || {}, failureReceipt, message);
      SpreadsheetApp.flush();
      archiveOldSyncLogs_(ss);
      protectReportSheet_(ss, 'Sync Log');
    } catch (logErr) {
      Logger.log('Could not write failure to Sync Log: ' + String(logErr));
    }

    return json_({
      ok: false,
      verified: false,
      error: message,
      rowsReceived: counts
    });

  } finally {
    if (lockAcquired) {
      try { lock.releaseLock(); } catch (ignore) {}
    }
  }
}


/**
 * Compare incoming report data with the last successfully written version.
 * Protected report tabs are maintained through this CRM, so unchanged reports
 * can safely avoid a full backup, rewrite, formatting pass and reprotection.
 */
function reportSignature_(rows) {
  var digest = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    JSON.stringify(rows || []),
    Utilities.Charset.UTF_8
  );
  return Utilities.base64Encode(digest);
}

function readReportSignatures_(props) {
  var raw = props.getProperty('VFORGE_REPORT_SIGNATURES') || '';
  if (!raw) return {};
  try {
    var parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (ignore) {
    // A damaged optimization cache must cause a safe rewrite, never a skipped report.
    return {};
  }
}

function getChangedReports_(data) {
  var props = PropertiesService.getScriptProperties();
  var signatures = readReportSignatures_(props);
  return VFORGE_REPORTS.filter(function(report) {
    var previous = Object.prototype.hasOwnProperty.call(signatures, report.key)
      ? signatures[report.key]
      : (props.getProperty('VFORGE_REPORT_SIGNATURE_' + report.key) || '');
    return previous !== reportSignature_(data[report.key]);
  });
}

function rememberReportSignatures_(data, reports) {
  var props = PropertiesService.getScriptProperties();
  var signatures = readReportSignatures_(props);
  (reports || []).forEach(function(report) {
    signatures[report.key] = reportSignature_(data[report.key]);
  });
  // One Script Properties write makes the checkpoint all-or-nothing. A
  // partial per-report update could otherwise cause a later retry to skip a
  // tab that rollback had restored to its previous contents.
  props.setProperty('VFORGE_REPORT_SIGNATURES', JSON.stringify(signatures));
}

/** Restore the exact prior optimization checkpoint after a failed sync rollback. */
function restoreReportSignatureCheckpoint_(props, previousValue) {
  if (previousValue === null || previousValue === undefined) {
    props.deleteProperty('VFORGE_REPORT_SIGNATURES');
  } else {
    props.setProperty('VFORGE_REPORT_SIGNATURES', previousValue);
  }
}

/**
 * Snapshot report tab contents before a multi-tab sync. Missing tabs are
 * recorded so rollback can remove tabs created by the failed attempt.
 */
function snapshotReportSheets_(ss, reports, data) {
  var backup = {};
  (reports || VFORGE_REPORTS).forEach(function(report) {
    var sh = ss.getSheetByName(report.name);
    if (!sh) {
      backup[report.name] = { exists: false };
      return;
    }
    var range = sh.getDataRange();
    // writeReport_ may auto-resize incoming columns and change header weight.
    // Capture those properties before the first report write so rollback can
    // restore the presentation as well as the underlying cell contents.
    var incomingRows = data && Array.isArray(data[report.key]) ? data[report.key] : [];
    var incomingCols = incomingRows.length ? Object.keys(incomingRows[0]).length : 0;
    var affectedCols = Math.max(sh.getLastColumn(), incomingCols);
    var columnWidths = [];
    for (var c = 1; c <= affectedCols; c++) {
      columnWidths.push(sh.getColumnWidth(c));
    }
    var headerFontWeights = affectedCols
      ? sh.getRange(1, 1, 1, affectedCols).getFontWeights()[0]
      : [];
    backup[report.name] = {
      exists: true,
      rows: range.getNumRows(),
      cols: range.getNumColumns(),
      values: range.getValues(),
      formulas: range.getFormulas(),
      frozenRows: sh.getFrozenRows(),
      columnWidths: columnWidths,
      headerFontWeights: headerFontWeights
    };
  });
  return backup;
}

/**
 * Restore report values/formulas and frozen headers after a failed sync.
 * This is a best-effort rollback. Each tab is attempted independently so
 * one Sheets service failure does not prevent restoration of later tabs; all
 * per-tab failures are reported together after the remaining tabs are tried.
 */
function restoreReportSheets_(ss, backup, reports) {
  var failures = [];
  (reports || VFORGE_REPORTS).forEach(function(report) {
    var prior = backup[report.name];
    if (!prior) return;
    try {
      var sh = ss.getSheetByName(report.name);
      if (!prior.exists) {
        if (sh) ss.deleteSheet(sh);
        return;
      }
      if (!sh) sh = ss.insertSheet(report.name);
      try {
        removeVforgeProtection_(sh);
        var currentRows = sh.getLastRow();
        var currentCols = sh.getLastColumn();
        if (currentRows > 0 && currentCols > 0) {
          sh.getRange(1, 1, currentRows, currentCols).clearContent();
        }
        if (prior.rows > 0 && prior.cols > 0) {
          var target = sh.getRange(1, 1, prior.rows, prior.cols);
          target.setValues(prior.values);
          prior.formulas.forEach(function(row, r) {
            row.forEach(function(formula, c) {
              if (formula) sh.getRange(r + 1, c + 1).setFormula(formula);
            });
          });
        }
        sh.setFrozenRows(prior.frozenRows || 0);
        (prior.columnWidths || []).forEach(function(width, index) {
          sh.setColumnWidth(index + 1, width);
        });
        if (prior.headerFontWeights && prior.headerFontWeights.length) {
          sh.getRange(1, 1, 1, prior.headerFontWeights.length)
            .setFontWeights([prior.headerFontWeights]);
        }
      } catch (restoreErr) {
        var detail = String(restoreErr && restoreErr.message ? restoreErr.message : restoreErr);
        failures.push(report.name + ': ' + detail);
      } finally {
        // Reapply protection even when restoring this tab's contents failed.
        try {
          protectReportSheet_(ss, report.name);
        } catch (protectErr) {
          var protectDetail = String(protectErr && protectErr.message ? protectErr.message : protectErr);
          failures.push(report.name + ' protection: ' + protectDetail);
        }
      }
    } catch (sheetErr) {
      var sheetDetail = String(sheetErr && sheetErr.message ? sheetErr.message : sheetErr);
      failures.push(report.name + ': ' + sheetDetail);
    }
  });
  if (failures.length) {
    throw new Error('Rollback failed for ' + failures.length +
      ' report tab(s): ' + failures.join('; '));
  }
}

function storeReceipt_(requestId, receipt) {
  if (!requestId || !isValidRequestId_(requestId)) return;
  var props = PropertiesService.getScriptProperties();
  props.setProperty('VFORGE_RECEIPT_' + requestId, JSON.stringify(receipt));
  // The receipt is committed once setProperty succeeds. Retention cleanup is
  // ancillary: a cleanup failure must not turn a stored success receipt into
  // a reported sync failure or trigger report rollback.
  try {
    cleanupReceiptProperties_(props);
  } catch (cleanupErr) {
    Logger.log('Receipt retention cleanup failed: ' + String(
      cleanupErr && cleanupErr.message ? cleanupErr.message : cleanupErr));
  }
}

/**
 * Keep the newest 100 receipt properties without a shared read-modify-write
 * index. The old index could lose IDs when pre-lock failures and an active
 * sync updated it concurrently. Each receipt is now independently stored;
 * concurrent cleanup passes only remove the oldest entries they observe.
 */
function cleanupReceiptProperties_(props) {
  var prefix = 'VFORGE_RECEIPT_';
  var names = props.getKeys ? props.getKeys() : [];
  var receipts = [];
  (names || []).forEach(function(name) {
    if (name.indexOf(prefix) !== 0 || name === 'VFORGE_RECEIPT_KEYS') return;
    var requestId = name.substring(prefix.length);
    if (!isValidRequestId_(requestId)) return;
    var raw = props.getProperty(name);
    var timestamp = 0;
    try {
      var receipt = JSON.parse(raw || 'null');
      var parsed = receipt && Date.parse(receipt.syncedAt);
      if (isFinite(parsed)) timestamp = parsed;
    } catch (ignore) {}
    receipts.push({ name: name, requestId: requestId, timestamp: timestamp });
  });

  receipts.sort(function(a, b) {
    if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
    return a.requestId < b.requestId ? -1 : (a.requestId > b.requestId ? 1 : 0);
  });
  while (receipts.length > 100) {
    props.deleteProperty(receipts.shift().name);
  }

  // Remove the legacy index after migrating to independent receipt keys.
  props.deleteProperty('VFORGE_RECEIPT_KEYS');
}


function readReceipt_(requestId) {
  var raw = PropertiesService.getScriptProperties()
    .getProperty('VFORGE_RECEIPT_' + requestId);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (ignore) { return null; }
}

/** Accept only bounded IDs generated by the CRM before using them as property keys. */
function isValidRequestId_(requestId) {
  return typeof requestId === 'string' && requestId.length <= 64 &&
    /^vforge_[a-z0-9]+_(?:[a-z0-9]{1,16}|[a-f0-9]{32})$/.test(requestId);
}

/** Require a shared secret stored in Apps Script Script Properties. */
function requireSyncToken_(providedToken) {
  var expectedToken = PropertiesService.getScriptProperties().getProperty('VFORGE_SYNC_TOKEN');
  if (!expectedToken || expectedToken.length < 32) {
    throw new Error('Google Sheets sync is not configured securely. Set VFORGE_SYNC_TOKEN in Apps Script Script Properties to a random value of at least 32 characters.');
  }
  if (typeof providedToken !== 'string' || providedToken.length !== expectedToken.length ||
      !constantTimeEquals_(providedToken, expectedToken)) {
    throw new Error('Unauthorized sync request. Check the Google Sheets sync token in CRM Settings.');
  }
}

function constantTimeEquals_(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  var diff = 0;
  for (var i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Prevent untrusted strings from becoming spreadsheet formulas. */
function safeSheetValue_(value) {
  if (typeof value !== 'string') return value;
  return /^[\s]*[=+\-@]/.test(value) ? "'" + value : value;
}

function validatePayload_(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Payload must be a JSON object');
  }
  VFORGE_REPORTS.forEach(function(report) {
    if (!Object.prototype.hasOwnProperty.call(data, report.key) ||
        !Array.isArray(data[report.key])) {
      throw new Error('Missing or invalid "' + report.key +
        '" array. No report tabs were changed.');
    }
    data[report.key].forEach(function(row, index) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        throw new Error('Invalid row ' + (index + 1) + ' in ' + report.key);
      }
    });
  });
}

function writeReport_(ss, name, rows) {
  var sh = ss.getSheetByName(name) || ss.insertSheet(name);
  removeVforgeProtection_(sh);

  if (!rows.length) {
    var previousRows = sh.getLastRow();
    var previousCols = sh.getLastColumn();
    if (previousRows > 0 && previousCols > 0) {
      sh.getRange(1, 1, previousRows, previousCols).clearContent();
    }
    sh.getRange(1, 1).setValue('No data');
    sh.setFrozenRows(0);
    return;
  }

  var headers = Object.keys(rows[0]);
  if (!headers.length) throw new Error('No columns supplied for ' + name);

  var values = [headers];
  rows.forEach(function(row, index) {
    var rowHeaders = Object.keys(row);
    if (rowHeaders.some(function(h) { return headers.indexOf(h) === -1; })) {
      throw new Error('Unexpected columns in ' + name + ', row ' + (index + 1));
    }
    values.push(headers.map(function(header) {
      var value = row[header];
      if (value === undefined || value === null) return '';
      if (typeof value === 'object') {
        throw new Error('Unsupported object value in ' + name + ', row ' +
          (index + 1) + ', column ' + header);
      }
      return safeSheetValue_(value);
    }));
  });

  // Write the complete replacement first. Only after it succeeds, clear stale
  // trailing cells from the previous report so a failed write won't blank it.
  var previousRows = sh.getLastRow();
  var previousCols = sh.getLastColumn();
  sh.getRange(1, 1, values.length, headers.length).setValues(values);

  if (previousRows > values.length && previousCols > 0) {
    sh.getRange(values.length + 1, 1,
      previousRows - values.length, previousCols).clearContent();
  }
  if (previousCols > headers.length) {
    sh.getRange(1, headers.length + 1,
      Math.max(previousRows, values.length), previousCols - headers.length).clearContent();
  }

  sh.getRange(1, 1, 1, headers.length).setFontWeight('bold');
  sh.setFrozenRows(1);
  sh.autoResizeColumns(1, headers.length);
}

function writeSyncLog_(ss, data, receipt, errorMessage) {
  var sh = ss.getSheetByName('Sync Log') || ss.insertSheet('Sync Log');
  removeVforgeProtection_(sh);

  var requiredHeaders = [
    'Received At', 'CRM Timestamp', 'Filament Rows', 'Product Rows',
    'Sales Rows', 'Customer Rows', 'Wastage Rows', 'Branch Transfer Rows',
    'Consumables Rows', 'Status', 'Verified', 'Spreadsheet ID', 'Error', 'Request ID'
  ];

  if (sh.getLastRow() === 0) {
    sh.getRange(1, 1, 1, requiredHeaders.length).setValues([requiredHeaders]);
  } else {
    var lastCol = Math.max(sh.getLastColumn(), 1);
    var existing = sh.getRange(1, 1, 1, lastCol).getValues()[0];
    requiredHeaders.forEach(function(header) {
      if (existing.indexOf(header) === -1) {
        existing.push(header);
        sh.getRange(1, existing.length).setValue(header);
      }
    });
  }

  // Failures are never throttled. For successful syncs, avoid adding another
  // row when exactly the same report data was already logged in the last
  // five minutes. The report tabs are still rewritten and verified above.
  if (!errorMessage) {
    var duplicateCheck = shouldLogSuccessfulSync_(data);
    if (!duplicateCheck.log) {
      return { recorded: false, reason: duplicateCheck.reason };
    }
  }

  var finalHeaders = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  var valuesByHeader = {
    'Received At': new Date(),
    'CRM Timestamp': data.syncedAt || '',
    'Filament Rows': rowCount_(data.filament),
    'Product Rows': rowCount_(data.products),
    'Sales Rows': rowCount_(data.sales),
    'Customer Rows': rowCount_(data.customers),
    'Wastage Rows': rowCount_(data.wastage),
    'Branch Transfer Rows': rowCount_(data.branchTransfers),
    'Consumables Rows': rowCount_(data.consumables),
    'Status': errorMessage ? 'FAILED' : 'Verified',
    'Verified': !!(receipt && receipt.verified),
    'Spreadsheet ID': ss.getId(),
    'Error': errorMessage || '',
    'Request ID': data.requestId || ''
  };
  sh.appendRow(finalHeaders.map(function(header) {
    var value = Object.prototype.hasOwnProperty.call(valuesByHeader, header)
      ? valuesByHeader[header] : '';
    return safeSheetValue_(value);
  }));

  if (!errorMessage) rememberSuccessfulSync_(data);
  return { recorded: true, reason: errorMessage ? 'Failure recorded' : 'New or changed data' };
}

/**
 * Return false only when the same complete report payload was successfully
 * logged less than five minutes ago. A changed payload is always logged.
 */
function shouldLogSuccessfulSync_(data) {
  var signature = successfulPayloadSignature_(data);
  var props = PropertiesService.getScriptProperties();
  var previousSignature = props.getProperty('VFORGE_LAST_SUCCESS_SIGNATURE') || '';
  var previousAt = Number(props.getProperty('VFORGE_LAST_SUCCESS_LOG_AT') || 0);
  var now = Date.now();
  var cooldownMs = 5 * 60 * 1000;

  if (signature && signature === previousSignature &&
      previousAt && now - previousAt < cooldownMs) {
    return {
      log: false,
      reason: 'Identical report data was already logged within the last 5 minutes'
    };
  }
  return { log: true, reason: '' };
}

function rememberSuccessfulSync_(data) {
  var props = PropertiesService.getScriptProperties();
  props.setProperty('VFORGE_LAST_SUCCESS_SIGNATURE', successfulPayloadSignature_(data));
  props.setProperty('VFORGE_LAST_SUCCESS_LOG_AT', String(Date.now()));
}

function successfulPayloadSignature_(data) {
  var payload = {};
  VFORGE_REPORTS.forEach(function(report) {
    payload[report.key] = data[report.key] || [];
  });
  var digest = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    JSON.stringify(payload),
    Utilities.Charset.UTF_8
  );
  return Utilities.base64Encode(digest);
}

/**
 * Keep the newest 1,000 records in Sync Log. Older rows are moved into
 * monthly archive tabs. Rows are deleted from the live log only after their
 * archive write succeeds. Request IDs prevent duplicate archiving on retry.
 */
function archiveOldSyncLogs_(ss) {
  var keepRows = 1000;
  var sh = ss.getSheetByName('Sync Log');
  if (!sh) return;

  var lastRow = sh.getLastRow();
  var lastCol = sh.getLastColumn();
  var dataRows = Math.max(0, lastRow - 1);
  var archiveCount = dataRows - keepRows;
  if (archiveCount <= 0 || lastCol <= 0) return;

  var headers = sh.getRange(1, 1, 1, lastCol).getValues()[0];
  var rows = sh.getRange(2, 1, archiveCount, lastCol).getValues();
  var receivedAtIndex = headers.indexOf('Received At');
  var requestIdIndex = headers.indexOf('Request ID');
  var groups = {};

  rows.forEach(function(row) {
    var rawDate = receivedAtIndex >= 0 ? row[receivedAtIndex] : null;
    var date = rawDate instanceof Date ? rawDate : new Date(rawDate);
    var monthKey = rawDate && !isNaN(date.getTime())
      ? Utilities.formatDate(date, 'Asia/Kolkata', 'yyyy-MM')
      : 'Undated';
    if (!groups[monthKey]) groups[monthKey] = [];
    groups[monthKey].push(row);
  });

  // Archive each month in batches. Existing Request IDs are checked before
  // appending so a retry after a partial failure cannot duplicate archived rows.
  var archiveFailures = [];
  Object.keys(groups).sort().forEach(function(monthKey) {
    var archiveName = 'Sync Log Archive ' + monthKey;
    try {
    var archive = ss.getSheetByName(archiveName) || ss.insertSheet(archiveName);
    removeVforgeProtection_(archive);

    var archiveLastCol = archive.getLastColumn();
    var archiveHeaders = archive.getLastRow() === 0
      ? [] : archive.getRange(1, 1, 1, archiveLastCol).getValues()[0];

    headers.forEach(function(header) {
      if (archiveHeaders.indexOf(header) === -1) archiveHeaders.push(header);
    });

    if (archive.getLastRow() === 0) {
      archive.getRange(1, 1, 1, archiveHeaders.length).setValues([archiveHeaders]);
      archive.setFrozenRows(1);
    } else if (archiveHeaders.length !== archiveLastCol) {
      archive.getRange(1, 1, 1, archiveHeaders.length).setValues([archiveHeaders]);
    }

    var archivedKeys = {};
    var archiveRequestIndex = archiveHeaders.indexOf('Request ID');
    var archiveRows = Math.max(0, archive.getLastRow() - 1);
    if (archiveRows > 0) {
      archive.getRange(2, 1, archiveRows, archiveHeaders.length)
        .getValues().forEach(function(archivedRow) {
          var archivedRequestId = archiveRequestIndex >= 0
            ? archivedRow[archiveRequestIndex] : '';
          var archivedKey = archivedRequestId
            ? 'id:' + String(archivedRequestId)
            : 'row:' + JSON.stringify(archivedRow);
          archivedKeys[archivedKey] = true;
        });
    }

    var pending = [];
    groups[monthKey].forEach(function(row) {
      var requestId = requestIdIndex >= 0 ? row[requestIdIndex] : '';
      var mapped = archiveHeaders.map(function(header) {
        var sourceIndex = headers.indexOf(header);
        return sourceIndex >= 0 ? row[sourceIndex] : '';
      });
      var key = requestId ? 'id:' + String(requestId) : 'row:' + JSON.stringify(mapped);
      if (archivedKeys[key]) return;
      archivedKeys[key] = true;
      pending.push(mapped);
    });

    if (pending.length) {
      var writeAt = archive.getLastRow() + 1;
      archive.getRange(writeAt, 1, pending.length, archiveHeaders.length)
        .setValues(pending);
      archive.getRange(1, 1, 1, archiveHeaders.length).setFontWeight('bold');
      archive.autoResizeColumns(1, archiveHeaders.length);
    }
    } catch (archiveErr) {
      var archiveDetail = String(archiveErr && archiveErr.message ? archiveErr.message : archiveErr);
      archiveFailures.push(archiveName + ': ' + archiveDetail);
    } finally {
      // Every archive tab gets a protection attempt even if creation, schema
      // expansion, row append, or formatting fails partway through.
      try {
        protectReportSheet_(ss, archiveName);
      } catch (protectErr) {
        var protectDetail = String(protectErr && protectErr.message ? protectErr.message : protectErr);
        archiveFailures.push(archiveName + ' protection: ' + protectDetail);
      }
    }
  });

  // Keep the source rows intact unless every archive batch and protection
  // attempt completed successfully. Retrying is safe because request IDs are
  // checked in each archive before appending.
  if (archiveFailures.length) {
    throw new Error('Sync Log archive maintenance failed: ' + archiveFailures.join('; '));
  }

  // All archive writes completed. Preserve the header and newest 1,000 rows.
  sh.deleteRows(2, archiveCount);
}
function rowCount_(rows) {
  return Array.isArray(rows) ? rows.length : 0;
}

function protectReportSheet_(ss, name) {
  var sh = ss.getSheetByName(name);
  if (!sh) return;

  removeVforgeProtection_(sh);
  var protection = sh.protect();
  protection.setDescription('VFORGE CRM - Read only. Edit data through the CRM.');
  protection.setWarningOnly(false);

  // The web app executes as its owner, who creates this protection and
  // remains able to edit the sheet. Avoid Session.getEffectiveUser(): it
  // requires the userinfo.email OAuth scope and can fail after report writes.
  // Leave existing collaborators unchanged; the spreadsheet owner retains access.
}

function removeVforgeProtection_(sh) {
  var failures = [];
  sh.getProtections(SpreadsheetApp.ProtectionType.SHEET).forEach(function(p) {
    var description = p.getDescription() || '';
    if (description.indexOf('VFORGE CRM') === 0) {
      try {
        p.remove();
      } catch (removeErr) {
        failures.push(description + ': ' +
          String(removeErr && removeErr.message ? removeErr.message : removeErr));
      }
    }
  });
  if (failures.length) {
    throw new Error('Could not remove ' + failures.length +
      ' VFORGE sheet protection(s): ' + failures.join('; '));
  }
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
