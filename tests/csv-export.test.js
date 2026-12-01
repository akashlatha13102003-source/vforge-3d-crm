'use strict';

const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const html = fs.readFileSync('index.html', 'utf8');

function extract(name, nextName) {
  const start = html.indexOf('function ' + name + '(');
  assert.notEqual(start, -1, name + ' must exist');
  const end = html.indexOf('\nfunction ' + nextName + '(', start + 10);
  assert.ok(end > start, 'end marker for ' + name + ' must exist');
  return html.slice(start, end).trimEnd();
}

const reportContext = {};
vm.createContext(reportContext);
vm.runInContext(extract('reportCsv', 'exportReportsCsv'), reportContext);
const report = reportContext.reportCsv([
  { Name: 'PLA', Count: 2 },
  { Name: 'ABS', Count: 3 }
]);
assert.equal(report, '"Name","Count"\n"PLA","2"\n"ABS","3"');
assert.equal(report.includes('\\n'), false, 'report CSV must not contain literal backslash-n separators');
const unsafeReport = reportContext.reportCsv([{ Name: '  =1+1', Count: -2 }]);
assert.equal(unsafeReport, '"Name","Count"\\n"'  + "'  =1+1" + '","-2', 'report CSV must neutralize formula-like strings but preserve numeric negatives');

const salesContext = {
  state: {
    sales: [{ id: 'sale-1', date: '2026-12-01', customerId: 'customer-1', branch: 'Main', status: 'paid', notes: '' }],
    customers: []
  },
  sortedSales: rows => rows,
  saleCostInfo: () => ({ known: true, total: 3 }),
  custName: () => 'Test Customer',
  saleLines: () => [{ productName: 'Lamp', qty: 1 }],
  num: value => Number(value),
  saleTaxable: () => 10,
  saleTax: () => 1.8,
  saleRev: () => 11.8,
  saleProfit: () => 7
};
vm.createContext(salesContext);
vm.runInContext(extract('csvCell', 'salesCsv') + '\n' + extract('salesCsv', 'offerFile'), salesContext);
assert.equal(salesContext.csvCell('   =1+1', true), "'   =1+1", 'leading whitespace must not bypass CSV formula neutralization');
assert.equal(salesContext.csvCell('\t@SUM(A1)', true), "'\t@SUM(A1)", 'tab-prefixed formulas must be neutralized');
assert.equal(salesContext.csvCell('Ordinary product', true), 'Ordinary product', 'ordinary text must remain unchanged');
const sales = salesContext.salesCsv();
assert.equal(sales.split('\n').length, 2, 'sales CSV must contain a separate header and data row');
assert.equal(sales.includes('\\n'), false, 'sales CSV must not contain literal backslash-n separators');

process.stdout.write('PASS report CSV uses real line breaks\n');
process.stdout.write('PASS sales CSV uses real line breaks\n');
