'use strict';

const fs = require('node:fs');
const assert = require('node:assert/strict');
const source = fs.readFileSync('index.html', 'utf8');

const start = source.indexOf("else if(a.indexOf('delete-supply:')===0)");
assert.notEqual(start, -1, 'supply delete handler must exist');
const end = source.indexOf("\\n", start);
const handler = source.slice(start, end < 0 ? source.length : end);
const guard = handler.indexOf('supplyDeleteError(sup,state)');
const deletion = handler.indexOf("remove('supplies'");
assert.ok(guard >= 0, 'supply deletion must call the shared history guard');
assert.ok(deletion > guard, 'history guard must run before deleting supply records');

const helperStart = source.indexOf('function supplyDeleteError(item,records){');
assert.notEqual(helperStart, -1, 'supply deletion history guard must exist');
const helperEnd = source.indexOf('function vSupplies()', helperStart + 10);
assert.notEqual(helperEnd, -1, 'supply deletion guard must be bounded by the next function');
const helper = source.slice(helperStart, helperEnd);
assert.match(helper, /item\\.purchases/);
assert.match(helper, /item\\.usage/);
assert.match(helper, /records\\.products/);
assert.match(helper, /return '';/, 'unused supplies without history must remain deletable');

process.stdout.write('PASS supplies with purchase, usage, or recipe history cannot be deleted\\n');
