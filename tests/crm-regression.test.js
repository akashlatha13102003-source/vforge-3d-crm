'use strict';

// Regression tests run against the actual pure business-logic functions extracted
// from index.html, so the checks fail if those source functions change behavior.
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const source = fs.readFileSync('index.html', 'utf8');
const sheetsScript = fs.readFileSync('google-apps-script/VFORGE_Sheets_Sync.gs', 'utf8');

function extractFunction(name) {
  const start = source.indexOf('function ' + name + '(');
  assert.notEqual(start, -1, 'function ' + name + ' must exist in index.html');
  // In this file, the declaration's closing brace is on its own unindented line.
  const end = source.indexOf('\nfunction ', start + 10);
  assert.notEqual(end, -1, 'function ' + name + ' must have a closing brace');
  return source.slice(start, end).trimEnd();
}

// saleProfit depends on saleCostInfo; keep both helpers in this extracted test context.
// saleCostInfo preserves sub-cent precision; reports round only at presentation time.
const declarations = [
  'normalizeBackupForValidation', 'validateBackupStructure', 'productDeletionError', 'saleStockWarnings', 'supplyTotals', 'productGst', 'saleLines', 'saleQty', 'productSoldQty', 'productMarketingQty', 'productConsumedQuantity', 'productAvailableQty', 'productProductionQuantityChangeError', 'productRecipeChangeError', 'productProductionStockError',
  'productExtraQtyForSale', 'productSavedExtraQtyForSale', 'saleRev', 'saleTax', 'saleTaxable', 'saleLineCostInfo', 'saleCostInfo',
  'saleCost', 'saleProfit', 'getStats', 'filamentSpoolCount', 'powerOf', 'productCost', 'productProductionStockError', 'fmtG', 'wastageExceedsStock'
].map(extractFunction).join('\n');

const context = {
  num: v => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; },
  loc: () => 'en-IN',
  safeHex: h => /^#[0-9a-f]{6}$/i.test(h || '') ? h : '#8a8f94',
  fkey: o => [o.brand, o.material, o.colour].map(v => String(v || '').trim().toLowerCase()).join('|'),
  fname: o => [o.brand, o.material, o.colour].filter(Boolean).join(' '),
  ver: 1,
  statsVer: -1,
  statsCache: null,
  state: { filaments: [], products: [], sales: [], wastage: [], marketing: [], printers: [], supplies: [], settings: { powerRate: 10.50 } },
};
vm.createContext(context);
vm.runInContext(declarations, context);

test('concurrent Supabase session refreshes share one token-rotation request', async () => {
  let resolveRefresh;
  let calls = 0;
  let savedConfig = { refreshToken: 'old-refresh-token' };
  const cloudContext = {
    cloudRefreshPromise: null,
    cloudSession: null,
    getCloudConfig: () => ({ ...savedConfig }),
    setCloudConfig: value => { savedConfig = { ...value }; },
    authFetch: (path, body) => {
      calls++;
      assert.equal(path, '/auth/v1/token?grant_type=refresh_token');
      assert.equal(body.refresh_token, 'old-refresh-token');
      return new Promise(resolve => { resolveRefresh = resolve; });
    }
  };
  vm.createContext(cloudContext);
  vm.runInContext(extractFunction('cloudRefresh'), cloudContext);
  const first = cloudContext.cloudRefresh();
  const second = cloudContext.cloudRefresh();
  assert.equal(first, second, 'concurrent callers should receive the same in-flight promise');
  assert.equal(calls, 1, 'only one rotating refresh-token request should be sent');
  resolveRefresh({
    access_token: 'new-access-token',
    refresh_token: 'new-refresh-token',
    user: { id: 'user-1' }
  });
  const [one, two] = await Promise.all([first, second]);
  assert.equal(one.access_token, 'new-access-token');
  assert.equal(two.refresh_token, 'new-refresh-token');
  assert.equal(savedConfig.refreshToken, 'new-refresh-token',
    'the rotated refresh token must be persisted before callers continue');
  assert.equal(cloudContext.cloudRefreshPromise, null,
    'the single-flight guard should clear after success');
});

test('failed Supabase session refresh clears the single-flight guard for retry', async () => {
  let rejectRefresh;
  let calls = 0;
  const cloudContext = {
    cloudRefreshPromise: null,
    cloudSession: null,
    getCloudConfig: () => ({ refreshToken: 'refresh-token' }),
    setCloudConfig: () => {},
    authFetch: () => {
      calls++;
      return new Promise((resolve, reject) => { rejectRefresh = reject; });
    }
  };
  vm.createContext(cloudContext);
  vm.runInContext(extractFunction('cloudRefresh'), cloudContext);
  const pending = cloudContext.cloudRefresh();
  rejectRefresh(new Error('temporary network failure'));
  await assert.rejects(pending, /temporary network failure/);
  assert.equal(cloudContext.cloudRefreshPromise, null,
    'a rejected refresh must not leave a permanently pending guard');
  assert.equal(calls, 1);
});

test('duplicate invoice lines aggregate stock demand before warning', () => {
  context.state = {
    products: [{ id: 'p1', name: 'Test print', quantityMade: 2, lines: [
      { key: 'pla|black', name: 'PLA black', grams: 10 },
      { key: 'pla|black', name: 'PLA black', grams: 5 }
    ] }],
    sales: [], marketing: []
  };
  const stats = new Map([['pla|black', { left: 20, name: 'PLA black' }]]);
  const warnings = context.saleStockWarnings([
    { productId: 'p1', qty: 2 },
    { productId: 'p1', qty: 2 }
  ], null, stats);
  assert.equal(warnings.length, 2, 'one finished-stock warning and one combined filament warning');
  assert.ok(warnings[0].includes('2 additional pieces need printing'));
  assert.ok(warnings[1].includes('need 30 g'), 'recipe grams must be multiplied by combined extra quantity');
  context.state = { products: [], sales: [], marketing: [], transfers: [] };
});

test('products with production, sales, Marketing, or transfer history cannot be deleted', () => {
  const product = { id: 'p1', quantityMade: 0 };
  context.state = {
    sales: [], marketing: [], transfers: [],
    products: [product]
  };
  assert.equal(context.productDeletionError(product), '',
    'an unused product with no references may be deleted');
  product.quantityMade = 4;
  assert.match(context.productDeletionError(product), /recorded production/,
    'recorded production must preserve the product history');
  product.quantityMade = 0;
  context.state.sales = [{ id: 's1', productId: 'p1', qty: 2 }];
  assert.match(context.productDeletionError(product), /sales, Marketing, or branch transfers/,
    'sales must preserve the product identity');
  context.state.sales = [];
  context.state.marketing = [{ id: 'm1', productId: 'p1', quantity: 1 }];
  assert.match(context.productDeletionError(product), /sales, Marketing, or branch transfers/,
    'Marketing entries must preserve the product identity');
  context.state.marketing = [];
  context.state.transfers = [{ id: 't1', productId: 'p1', quantity: 1 }];
  assert.match(context.productDeletionError(product), /sales, Marketing, or branch transfers/,
    'branch transfers must preserve the product identity');
  context.state = { products: [], sales: [], marketing: [], transfers: [] };
});

test('produced product recipe edits cannot rewrite historical filament consumption', () => {
  const product = { quantityMade: 5, lines: [{ key: 'pla|black', grams: 20 }] };
  assert.equal(context.productRecipeChangeError(product, [{ key: 'pla|black', grams: 20 }]), '',
    'unchanged recipes remain editable alongside product metadata');
  assert.match(context.productRecipeChangeError(product, [
    { key: 'pla|black', grams: 10 }, { key: 'petg|white', grams: 5 }
  ]), /would rewrite historical stock usage/,
  'changing recipe quantities or filament identity must be blocked after production');
  assert.equal(context.productRecipeChangeError({ quantityMade: 0, lines: [] }, [
    { key: 'petg|white', grams: 5 }
  ]), '', 'recipes can still be changed before any production or demand exists');
  context.state = {
    sales: [{ id: 's1', productId: 'p2', qty: 3 }],
    marketing: [],
    products: [{ id: 'p2', quantityMade: 0, lines: [{ key: 'pla|black', grams: 20 }] }]
  };
  assert.match(context.productRecipeChangeError(context.state.products[0], [
    { key: 'petg|white', grams: 5 }
  ]), /recorded production, sales or Marketing usage/,
  'a sale made before production is logged must also preserve its original recipe');
  context.state.sales = [];
  context.state.marketing = [{ id: 'm1', productId: 'p2', quantity: 2 }];
  assert.match(context.productRecipeChangeError(context.state.products[0], [
    { key: 'petg|white', grams: 5 }
  ]), /recorded production, sales or Marketing usage/,
  'Marketing usage must also preserve the recipe when production count is zero');
});

test('reducing recorded production cannot silently refund consumed stock', () => {
  context.state = {
    sales: [{ id: 's1', productId: 'p1', qty: 2 }],
    marketing: [{ id: 'm1', productId: 'p1', quantity: 1 }],
    products: [{ id: 'p1', quantityMade: 10, consumables: [] }],
    filaments: [], supplies: [], printers: [], wastage: [],
    settings: { powerRate: 10.5 }
  };
  assert.match(context.productProductionQuantityChangeError(context.state.products[0], 8),
    /would restore filament and consumable stock/,
    'lowering recorded production below prior consumption must be blocked');
  context.state.sales[0].qty = 10;
  context.state.marketing[0].quantity = 2;
  assert.equal(context.productProductionQuantityChangeError(context.state.products[0], 3), '',
    'lowering the production count is safe when sales and Marketing already account for the same consumed quantity');
  assert.equal(context.productProductionQuantityChangeError(null, 0), '',
    'new products have no prior production to reverse');
});

function approx(actual, expected, label) {
  assert.ok(Math.abs(actual - expected) < 0.001, label + ': expected ' + expected + ', got ' + actual);
}

function test(name, fn) {
  try { fn(); process.stdout.write('PASS ' + name + '\n'); }
  catch (e) { process.stderr.write('FAIL ' + name + ': ' + e.message + '\n'); process.exitCode = 1; }
}


test('legacy filament purchases without a spool count contribute one spool to stock and weighted cost', () => {
  context.state = {
    filaments: [{ id: 'legacy-spool', brand: 'Anycubic', material: 'PLA', colour: 'Red', weight: 1000, total: 1200 }],
    products: [], sales: [], wastage: [], marketing: [], printers: [], supplies: [],
    settings: { powerRate: 10.5 }
  };
  context.ver++;
  context.statsCache = null;
  context.statsVer = -1;
  const stats = context.getStats().get('anycubic|pla|red');
  approx(stats.bought, 1000, 'legacy purchase stock');
  approx(stats.left, 1000, 'legacy remaining stock');
  approx(stats.cpg, 1.2, 'legacy weighted cost per gram');
});

test('consumable stock tracks per-piece usage across produced, sold, and marketed quantities', () => {
  context.state = {
    filaments: [], printers: [], sales: [], marketing: [], wastage: [],
    products: [{ id: 'p1', quantityMade: 0, consumables: [{ supplyId: 'glue', quantity: 0.5 }] }],
    supplies: [{ id: 'glue', purchases: [{ quantity: 10, total: 100 }], usage: [] }],
    settings: { powerRate: 10.5 }
  };
  context.ver++; context.statsCache = null; context.statsVer = -1;
  approx(context.supplyTotals(context.state.supplies[0]).used, 0,
    'an unproduced recipe must not consume physical consumable stock');
  context.state.products[0].quantityMade = 10;
  context.ver++; context.statsCache = null; context.statsVer = -1;
  approx(context.supplyTotals(context.state.supplies[0]).used, 5,
    'ten produced pieces consume ten times the per-piece quantity');
  context.state.sales = [{ id: 's1', productId: 'p1', qty: 12 }];
  context.state.marketing = [{ id: 'm1', productId: 'p1', quantity: 2 }];
  context.ver++; context.statsCache = null; context.statsVer = -1;
  approx(context.supplyTotals(context.state.supplies[0]).used, 7,
    'extra sold and marketed pieces are included when demand exceeds recorded production');
});

test('product consumables are included in unit cost using weighted-average purchase cost', () => {
  context.state = {
    filaments: [], products: [], sales: [], wastage: [], marketing: [], printers: [],
    supplies: [{ id: 'lamp-set', name: 'Lamp Set', unit: 'pcs', purchases: [
      { quantity: 10, total: 2000 }, { quantity: 5, total: 1000 }
    ], usage: [] }],
    settings: { powerRate: 10.5 }
  };
  const cost = context.productCost({ lines: [], consumables: [{ supplyId: 'lamp-set', quantity: 1 }], printerId: '', printHours: 0, otherCost: 50 }, new Map());
  approx(context.supplyTotals(context.state.supplies[0]).unitCost, 200, 'weighted average unit cost');
  approx(cost.consumables, 200, 'one consumable per product');
  approx(cost.total, 250, 'consumable plus other cost');
  const two = context.productCost({ lines: [], consumables: [{ supplyId: 'lamp-set', quantity: 2 }], printerId: '', printHours: 0, otherCost: 50 }, new Map());
  approx(two.total, 450, 'two consumables plus other cost');
});

test('product production rejects quantities that exceed available filament and permits exact stock', () => {
  const stats = new Map([['green', { name: 'Anycubic PLA Green', left: 600 }]]);
  const recipe = [{ key: 'green', name: 'Anycubic PLA Green', grams: 145 }];
  assert.equal(context.productProductionStockError(recipe, 4, stats, [], 0, 0), '');
  assert.match(context.productProductionStockError(recipe, 5, stats, [], 0, 0), /725 g required.*600 g available/i);
});

test('editing a product gives back its existing recipe consumption before validating new quantity', () => {
  const stats = new Map([['green', { name: 'Anycubic PLA Green', left: 310 }]]);
  const oldRecipe = [{ key: 'green', name: 'Anycubic PLA Green', grams: 145 }];
  assert.equal(context.productProductionStockError(oldRecipe, 4, stats, oldRecipe, 2, 0), '');
  assert.match(context.productProductionStockError(oldRecipe, 7, stats, oldRecipe, 2, 0), /1,?015 g required.*600 g available/i);
});

test('multi-product sale quantity is the sum of all invoice line quantities', () => {
  const sale = { qty: 1, lineItems: [
    { productId: 'batman', productName: 'Batman', qty: 1 },
    { productId: 'spiderman', productName: 'Spiderman pose 1', qty: 1 }
  ] };
  assert.equal(context.saleQty(sale), 2);
  assert.equal(context.saleQty({ productId: 'legacy', qty: 3 }), 3);
});

test('legacy sale with zero saved unit cost falls back to current product recipe cost', () => {
  context.state = {
    filaments: [{ key: 'green', brand: 'Anycubic', material: 'PLA', colour: 'Green', weight: 600, spools: 1, total: 600 }],
    products: [{ id: 'funko', name: 'Akash Funko', lines: [{ key: 'green', grams: 145 }], printerId: 'kobra', printHours: 4.116, otherCost: 50, quantityMade: 3 }],
    sales: [{ id: 'sale-1', lineItems: [{ productId: 'funko', productName: 'Akash Funko', qty: 3, unitPrice: 700, unitCost: 0 }] }],
    wastage: [], printers: [{ id: 'kobra', watts: 500 }], settings: { powerRate: 10.5 }
  };
  context.statsCache = null;
  context.statsVer = -1;
  context.ver = (context.ver || 0) + 1;
  approx(context.saleCost(context.state.sales[0]), 649.827, 'three units should cost 3 × 216.609');
});

test('GST-exclusive price adds tax without changing taxable value', () => {
  const result = context.productGst({ gstRate: 18, priceMode: 'exclusive' }, 100);
  assert.equal(result.taxable, 100);
  assert.equal(result.gst, 18);
  assert.equal(result.total, 118);
});

test('GST-inclusive price extracts tax from final price', () => {
  const result = context.productGst({ gstRate: 18, priceMode: 'inclusive' }, 118);
  assert.equal(result.taxable, 100);
  assert.equal(result.gst, 18);
  assert.equal(result.total, 118);
});

test('multi-item invoice totals and profit exclude collected GST', () => {
  const sale = { lineItems: [
    { productId: 'a', productName: 'A', qty: 2, unitPrice: 100, unitCost: 40, taxableUnit: 100, gstUnit: 18, finalUnit: 118, gstRate: 18, priceMode: 'exclusive' },
    { productId: 'b', productName: 'B', qty: 1, unitPrice: 118, unitCost: 50, taxableUnit: 100, gstUnit: 18, finalUnit: 118, gstRate: 18, priceMode: 'inclusive' }
  ] };
  approx(context.saleRev(sale), 354, 'invoice total');
  approx(context.saleTaxable(sale), 300, 'taxable value');
  approx(context.saleTax(sale), 54, 'GST amount');
  approx(context.saleCost(sale), 130, 'cost');
  approx(context.saleProfit(sale), 170, 'profit before GST remittance');
});

test('legacy single-product sale still calculates total and taxable value', () => {
  const sale = { productId: 'legacy', qty: 2, unitPrice: 100, unitCost: 40, gstRate: 18, priceMode: 'exclusive' };
  approx(context.saleRev(sale), 236, 'legacy invoice total');
  approx(context.saleTaxable(sale), 200, 'legacy taxable value');
  approx(context.saleCost(sale), 80, 'legacy cost');
  approx(context.saleProfit(sale), 120, 'legacy profit');
});

test('quantity made deducts recipe stock once, with only excess sales deducting extra', () => {
  context.state = {
    filaments: [{ id: 'purchase-1', key: 'brand|pla|red', brand: 'Brand', material: 'PLA', colour: 'Red', hex: '#ff0000', weight: 1000, spools: 1, total: 2000, date: '2026-01-01', createdAt: '2026-01-01T00:00:00Z' }],
    products: [{ id: 'p1', name: 'Test product', quantityMade: 3, lines: [{ key: 'brand|pla|red', grams: 100 }] }],
    sales: [{ id: 's1', productId: 'p1', qty: 2, unitPrice: 100, unitCost: 10 }],
    wastage: [], settings: {}
  };
  context.ver++; context.statsCache = null;
  approx(context.getStats().get('brand|pla|red').left, 700, 'stock after 3 made and 2 sold');
  context.state.sales[0].qty = 4;
  context.ver++; context.statsCache = null;
  approx(context.getStats().get('brand|pla|red').left, 600, 'stock after 3 made and 4 sold');
});


test('product availability subtracts sold and Marketing quantities from quantity made', () => {
  context.state = {
    products: [{ id: 'p1', quantityMade: 2, lines: [] }],
    sales: [{ id: 's1', productId: 'p1', qty: 1 }],
    marketing: [{ id: 'm1', productId: 'p1', quantity: 1 }],
    filaments: [], wastage: [], settings: {}
  };
  assert.equal(context.productAvailableQty('p1'), 0, 'one of two made is sold and the other is allocated to Marketing');
  assert.equal(context.productAvailableQty('p1', 's1'), 1, 'editing a sale excludes that sale but keeps Marketing allocation');
});

test('Marketing allocations reduce finished stock and new-product filament exactly once', () => {
  context.state = {
    filaments: [{ id: 'purchase-1', key: 'brand|pla|red', brand: 'Brand', material: 'PLA', colour: 'Red', hex: '#ff0000', weight: 1000, spools: 1, total: 1000 }],
    products: [{ id: 'p1', name: 'Existing product', quantityMade: 2, lines: [{ key: 'brand|pla|red', grams: 100 }] }],
    sales: [], wastage: [], marketing: [{ id: 'm1', productId: 'p1', quantity: 1, consumeFilament: false }],
    printers: [], settings: { powerRate: 10.5 }
  };
  context.ver++; context.statsCache = null;
  assert.equal(context.productAvailableQty('p1'), 1, 'one existing piece remains after Marketing allocation');
  approx(context.getStats().get('brand|pla|red').left, 800, 'existing product filament was consumed at production, not again at allocation');

  context.state.products = [];
  context.state.marketing = [{ id: 'm2', productId: '', quantity: 2, consumeFilament: true, lines: [{ key: 'brand|pla|red', grams: 50 }] }];
  context.ver++; context.statsCache = null;
  approx(context.getStats().get('brand|pla|red').left, 900, 'new product without catalogue entry consumes 2 × 50g');

  context.state.products = [{ id: 'p2', name: 'New catalogue product', quantityMade: 2, lines: [{ key: 'brand|pla|red', grams: 50 }] }];
  context.state.marketing = [{ id: 'm3', productId: 'p2', quantity: 2, consumeFilament: false, lines: [{ key: 'brand|pla|red', grams: 50 }] }];
  context.ver++; context.statsCache = null;
  approx(context.getStats().get('brand|pla|red').left, 900, 'new product added to catalogue consumes production grams only once');
  assert.equal(context.productAvailableQty('p2'), 0, 'all pieces made for Marketing are allocated, not available for sale');
});

test('sale filament warning counts only pieces beyond available finished stock', () => {
  context.state = {
    products: [{ id: 'p1', quantityMade: 2, lines: [{ key: 'pla|green', grams: 145 }] }],
    sales: [], filaments: [], wastage: [], settings: {}
  };
  assert.equal(context.productExtraQtyForSale('p1', 3, null), 1, 'selling three when two are made requires one additional print');
  assert.equal(145 * context.productExtraQtyForSale('p1', 3, null), 145, 'only 145g is required for the third piece');
  context.state.sales = [{ id: 's1', productId: 'p1', qty: 3 }];
  assert.equal(context.productSavedExtraQtyForSale('p1', 's1'), 1, 'editing the saved sale adds back only its one excess-produced piece');
  assert.equal(context.productExtraQtyForSale('p1', 3, 's1'), 1, 'editing the saved sale still needs only one extra piece');
});


test('sale form explicitly warns when additional finished pieces need printing', () => {
  const start = source.indexOf('function openSale(');
  const end = source.indexOf('/* ---------- forms: customer ---------- */', start);
  const form = source.slice(start, end);
  assert.match(form, /warnings=saleStockWarnings\(rows,s\?s\.id:null,S\)/);
  assert.match(source, /function saleStockWarnings\(items,saleId,stats\)/);
});

test('sales covered by existing finished stock require no additional filament', () => {
  context.state = {
    products: [{ id: 'p1', quantityMade: 5, lines: [{ key: 'pla|green', grams: 145 }] }],
    sales: [{ id: 's1', productId: 'p1', qty: 2 }],
    marketing: [], filaments: [], wastage: [], settings: {}
  };
  assert.equal(context.productAvailableQty('p1'), 3);
  assert.equal(context.productExtraQtyForSale('p1', 3, null), 0);
});

test('filament stock breakdown explicitly displays recorded wastage', () => {
  const start = source.indexOf('function spoolRow(');
  const end = source.indexOf('function vStart()', start);
  const row = source.slice(start, end);
  assert.match(row, /fmtG\(e\.wastageUsed\|\|0\)\+' wastage recorded,/);
});

test('wastage reduces filament stock once and recalculates on edit/delete', () => {
  context.state = {
    filaments: [{ id: 'purchase-1', key: 'brand|pla|red', brand: 'Brand', material: 'PLA', colour: 'Red', hex: '#ff0000', weight: 1000, spools: 1, total: 2000, date: '2026-01-01', createdAt: '2026-01-01T00:00:00Z' }],
    products: [], sales: [],
    wastage: [{ id: 'w1', filamentKey: 'brand|pla|red', grams: 100 }],
    settings: {}
  };
  context.ver++; context.statsCache = null;
  approx(context.getStats().get('brand|pla|red').left, 900, 'stock after 100g wastage');
  context.state.wastage[0].grams = 150;
  context.ver++; context.statsCache = null;
  approx(context.getStats().get('brand|pla|red').left, 850, 'stock after editing wastage to 150g');
  context.state.wastage = [];
  context.ver++; context.statsCache = null;
  approx(context.getStats().get('brand|pla|red').left, 1000, 'stock after deleting wastage');
});


test('cloud record reads and deletes are explicitly scoped to the signed-in user', () => {
  assert.match(source, /function rows\(col\)[\s\S]{0,350}user_id=eq\.'\+encodeURIComponent\(cloudSession\.user\.id\)/);
  assert.match(source, /remove:function\(col,id\)[\s\S]{0,450}user_id=eq\.'\+encodeURIComponent\(cloudSession\.user\.id\)/);
  assert.match(source, /user_id:cloudSession\.user\.id/);
});

test('JSON backup export includes all CRM collections/settings including Marketing', () => {
  const exportStart = source.indexOf("offerFile('vforge-3d-backup.json'");
  assert.notEqual(exportStart, -1, 'JSON backup export action must exist');
  const exportHandler = source.slice(exportStart, exportStart + 700);
  for (const key of ['filaments','printers','products','customers','sales','wastage','transfers','supplies','marketing','settings']) {
    assert.match(exportHandler, new RegExp(key + ':state\\.' + key));
  }
});
test('Google Sheets payload includes all report groups supported by the CRM', () => {
  const start = source.indexOf('function sheetsPayload(){');
  assert.notEqual(start, -1, 'sheetsPayload must exist');
  const end = source.indexOf('function testGoogleSheets()', start);
  assert.notEqual(end, -1, 'sheetsPayload must end before testGoogleSheets');
  const payload = source.slice(start, end);
  for (const key of ['filament','products','sales','customers','wastage','branchTransfers','consumables']) {
    assert.ok(payload.includes(key + ':'), 'Sheets payload must include ' + key);
  }
});


test('Supabase preflight remains read-only and covers required security metadata', () => {
  const sql = fs.readFileSync('docs/READ_ONLY_SUPABASE_SECURITY_PREFLIGHT.sql', 'utf8');
  const executable = sql.replace(/--.*$/gm, '').toLowerCase();
  for (const fragment of [
    'from pg_policies',
    'from information_schema.columns',
    'from pg_constraint',
    'group by workspace_id, collection',
    'having count(*) > 1',
    'relrowsecurity'
  ]) assert.ok(executable.includes(fragment), 'preflight SQL must include ' + fragment);
  assert.doesNotMatch(executable, /\b(insert|update|delete|alter|drop|create|truncate|grant|revoke)\b/, 'preflight SQL must not mutate database state');
});


test('shared-workspace migration checklist remains explicitly review-only', () => {
  const checklist = fs.readFileSync('docs/SHARED_WORKSPACE_MIGRATION_REVIEW_CHECKLIST.md', 'utf8');
  assert.match(checklist, /draft \/ not approved for production/i);
  assert.match(checklist, /Replace—not merely supplement—the existing permissive user-only record policies/);
  assert.match(checklist, /separate Admin, Staff, and second workspace/);
  assert.match(checklist, /No database migration has been run by this checklist/);
});


test('workspace rollout runbook requires staging and coordinated app/database cutover', () => {
  const runbook = fs.readFileSync('docs/SHARED_WORKSPACE_ROLLOUT_RUNBOOK.md', 'utf8');
  assert.match(runbook, /Status: draft only/);
  assert.match(runbook, /staging database migration and RLS tests/i);
  assert.match(runbook, /Replace the four permissive user-only policies/);
  assert.match(runbook, /Never deploy a workspace-only database policy set while the old user-scoped adapter is still the active production client/);
  assert.match(runbook, /No production database migration has been applied by this runbook/);
});

test('backup structure validation rejects missing and empty record IDs', () => {
  const backup = {
    schemaVersion: 2,
    filaments: [{ id: 'f1' }, { id: '' }, { name: 'missing id' }],
    printers: [], products: [], customers: [], sales: [], wastage: [],
    transfers: [], supplies: [], marketing: [], settings: {}
  };
  const result = context.validateBackupStructure(backup);
  assert.equal(result.errors.length, 2, 'each record without a non-empty string ID must be an error');
  assert.ok(result.errors.some(x => /filaments record 2 must have a non-empty string ID/.test(x)));
  assert.ok(result.errors.some(x => /filaments record 3 must have a non-empty string ID/.test(x)));
  assert.equal(result.counts.filaments, 3);
});

test('backup structure validation warns about duplicate IDs without hiding the issue', () => {
  const backup = {
    schemaVersion: 2,
    filaments: [{ id: 'f1' }, { id: 'f1' }],
    printers: [], products: [], customers: [], sales: [], wastage: [],
    transfers: [], supplies: [], marketing: [], settings: {}
  };
  const result = context.validateBackupStructure(backup);
  assert.equal(result.errors.length, 0);
  assert.ok(result.warnings.some(x => /filaments has 1 duplicate record ID/.test(x)));
});

test('backup validator is read-only and checks all exported collections', () => {
  assert.match(source, /data-backup-preview/);
  const legacy = { filaments: [] };
  context.normalizeBackupForValidation(legacy);
  assert.equal(Array.isArray(legacy.marketing), true, 'legacy backups with no Marketing field receive an empty collection');
  assert.equal(legacy.marketing.length, 0, 'legacy Marketing collection starts empty');
  const malformed = { marketing: { unexpected: true } };
  context.normalizeBackupForValidation(malformed);
  assert.deepEqual(malformed.marketing, { unexpected: true },
    'a present but malformed Marketing value must remain visible for validation rather than being discarded');
  assert.match(source, /function validateBackupStructure\(data\)/);
  assert.match(source, /typeof row\.id!=='string'\|\|!row\.id\.trim\(\)/);
  assert.match(source, /if\(!Array\.isArray\(data\[k\]\)\)\{errors\.push\(k\+' must be an array\.'\);return;\}/);
  assert.match(source, /JSON\.parse\(raw\)/);
  assert.match(source, /schemaVersion/);
  for (const key of ['filaments','printers','products','customers','sales','wastage','transfers','settings']) {
    assert.match(source, new RegExp(key));
  }
  assert.match(source, /This is a read-only preview/);
  assert.match(source, /No records were imported, merged, replaced, or deleted/);
});


test('wastage entry rejects missing filament and amounts exceeding available stock', () => {
  assert.match(source, /if\(!e\)return fail\(f,'Choose a valid filament/);
  assert.match(source, /if\(wastageExceedsStock\(g,e\.left\)\)return fail\(f,'Wastage exceeds available stock/);
});


test('wastage stock guard rejects amounts above stock and any positive wastage when stock is zero/negative', () => {
  assert.equal(context.wastageExceedsStock(1000, 896), true, '1000g must be rejected when only 896g remains');
  assert.equal(context.wastageExceedsStock(896, 896), false, 'exactly available stock may be recorded');
  assert.equal(context.wastageExceedsStock(1, 0), true, 'positive wastage must be rejected at zero stock');
  assert.equal(context.wastageExceedsStock(1, -104), true, 'positive wastage must be rejected at negative stock');
});

test('product consumables are optional, multiple, and reflected in Consumables stock without duplicate usage records', () => {
  context.state = {
    products: [{ id: 'p1', quantityMade: 1, consumables: [
      { supplyId: 'box', name: 'Packaging box', quantity: 2 },
      { supplyId: 'tape', name: 'Tape', quantity: 3 }
    ] }],
    sales: [], marketing: [],
    supplies: [
      { id: 'box', purchases: [{ quantity: 10, total: 100 }], usage: [{ quantity: 1 }] },
      { id: 'tape', purchases: [{ quantity: 20, total: 50 }], usage: [] }
    ]
  };
  const totals = context.supplyTotals;
  assert.equal(totals(context.state.supplies[0]).used, 3, 'manual usage plus product usage');
  assert.equal(totals(context.state.supplies[0]).left, 7, 'packaging stock after product save');
  assert.equal(totals(context.state.supplies[1]).left, 17, 'tape stock after product save');
  context.state.products[0].consumables = [{ supplyId: 'box', quantity: 4 }];
  assert.equal(totals(context.state.supplies[0]).left, 5, 'editing the product replaces its prior allocation');
  context.state.products[0].consumables = [];
  assert.equal(totals(context.state.supplies[0]).left, 9, 'removing product consumables returns stock');
});

test('Add Product supports optional multiple consumables and validates stock before saving', () => {
  const start = source.indexOf('function openProduct(');
  const end = source.indexOf('/* ---------- forms: printer ---------- */', start);
  const form = source.slice(start, end);
  assert.match(form, /Consumables used <span class="opt">optional/);
  assert.match(form, /data-add-consumable/);
  assert.match(form, /data-remove-consumable/);
  assert.match(form, /selectedConsumables/);
  assert.match(form, /Not enough '\+supply\.name/);
  assert.match(form, /consumables:selectedConsumables/);
});

test('Marketing entries can be edited without replacing their record or changing production accounting', () => {
  assert.match(source, /function openMarketingEdit\(id\)/);
  assert.match(source, /data-act="edit-marketing:'\+esc\(m\.id\)/);
  assert.match(source, /openMarketingEdit\(a\.slice\(15\)\)/);
  assert.match(source, /save\('marketing',m\.id,updated\)/);
  assert.match(source, /quantity:qty/);
  assert.match(source, /Production quantity, filament recipe and recorded production costs are kept unchanged/);
  assert.match(source, /productAvailableQty\(product\.id,null\)\+currentQty/);
});

test('Google Sheets auto-sync covers every collection that contributes to report tabs', () => {
  const start = source.indexOf("var SHEETS_SYNC_COLLECTIONS=");
  const end = source.indexOf("function save(col,id,data)", start);
  assert.notEqual(start, -1, 'report-driving collection list must exist');
  assert.notEqual(end, -1, 'auto-sync collection helper must precede save/remove');
  const syncCoverage = source.slice(start, end);
  for (const collection of ['filaments','printers','products','customers','sales','wastage','transfers','supplies']) {
    assert.match(syncCoverage, new RegExp("'" + collection + "'"), collection + ' must trigger auto-sync');
  }
  assert.match(syncCoverage, /function shouldAutoSyncCollection\(col\)/);
  assert.match(source, /function refreshAfterMutation\(col,id,data,removed,action\)/);
  assert.match(source, /queueAutoSheetsSync\(action\+'\:'\+col\)/);
});

test('Google Sheets receipt polling retries when JSONP loads without invoking its callback', () => {
  const start = source.indexOf('function syncGoogleSheets(silent)');
  const end = source.indexOf('function reportCsv(rows)', start);
  assert.notEqual(start, -1, 'Google Sheets sync function must exist');
  const sync = source.slice(start, end);
  assert.match(sync, /receiptCallbackSeen=false/);
  assert.match(sync, /script\.onload=function\(\)/,
    'successful script load without JSONP callback must be detected');
  assert.match(sync, /!finished&&!receiptCallbackSeen&&!pollTimer/,
    'a missing callback must schedule another receipt poll');
  assert.match(sync, /receiptCallbackSeen=true/,
    'valid JSONP callback must prevent duplicate fallback polling');
});

test('Google Sheets timeout is treated as an ambiguous outcome and waits five minutes', () => {
  const start = source.indexOf('function syncGoogleSheets(silent)');
  const end = source.indexOf('function reportCsv(rows)', start);
  const sync = source.slice(start, end);
  assert.match(sync, /timeoutError\.ambiguous=true/);
  assert.match(sync, /\},300000\)/, 'receipt polling must allow a bounded five-minute window');
  assert.match(sync, /activeSheetsSyncPromise\)return activeSheetsSyncPromise/,
    'manual and automatic callers must share one in-flight request');
});

test('automatic Sheets sync does not retry or drain queued work after an ambiguous timeout', () => {
  const start = source.indexOf('function queueAutoSheetsSync(reason,retryCount)');
  const end = source.indexOf('function syncStateAfterSave(col)', start);
  const queue = source.slice(start, end);
  const ambiguous = queue.indexOf('if(error&&error.ambiguous)');
  const retry = queue.indexOf('if(attempts<2)');
  assert.ok(ambiguous >= 0 && ambiguous < retry,
    'ambiguous timeout must stop before retry scheduling');
  assert.match(queue.slice(ambiguous, retry), /automatic retry suppressed/);
});

test('automatic Google Sheets sync preserves queued changes and retries transient failures', () => {
  const start = source.indexOf('function queueAutoSheetsSync(reason,retryCount)');
  const end = source.indexOf('function syncStateAfterSave(col)', start);
  assert.notEqual(start, -1, 'auto-sync queue must exist');
  const queue = source.slice(start, end);
  assert.match(queue, /if\(autoSheetsQueued\)/);
  assert.match(queue, /queued-after-failure/);
  assert.match(queue, /attempts<2/);
  assert.match(queue, /syncGoogleSheets\(true\)/);
});



test('Filament tab search filters shelf stock and purchase history by filament and colour details', () => {
  assert.match(source, /data-filament-tab-search/);
  assert.match(source, /class="spool filament-search-item" data-filament-search-text=/);
  assert.match(source, /class="click filament-search-item" data-filament-search-text=/);
  for (const field of ['fname(p)','p.brand','p.material','p.colour','p.filamentType','p.supplier','c.name','c.hex']) {
    assert.ok(source.includes(field), 'filament search should include ' + field);
  }
  assert.match(source, /terms\.every\(function\(term\)/);
  assert.match(source, /item\.hidden=!match/);
  assert.match(source, /data-filament-search-empty/);
});


test('Filament search query survives cloud refresh re-renders until cleared or changed', () => {
  assert.ok(source.includes("filamentSearch:'"), 'search query must be stored in state');
  assert.ok(source.includes("search.value=state.filamentSearch||''"), 'query must be restored after render');
  assert.ok(source.includes('function applyFilamentSearch()'), 'shared filter must be reusable after render');
  assert.ok(source.includes("if(state.view==='filament')"), 'filter restoration must be limited to Filament tab');
  assert.ok(source.includes('state.filamentSearch=e.target.value'), 'typing and clearing must update stored query');
  assert.ok(source.includes('terms.every(function(term)'), 'all search terms must still be matched');
});


test('Google Sheets receipt IDs use secure unpredictable nonces and accept legacy in-flight IDs', () => {
  assert.match(source, /window\.crypto\.getRandomValues\(randomBytes\)/);
  assert.match(source, /var randomBytes=new Uint8Array\(16\)/);
  assert.match(source, /var requestId='vforge_'\+Date\.now\(\)\.toString\(36\)\+'_\'\+nonce/);
  assert.match(sheetsScript, /\(\?:\[a-z0-9\]\{1,16\}\|\[a-f0-9\]\{32\}\)/);
});

test('public Google Sheets receipts do not expose detailed server error traces', () => {
  assert.match(sheetsScript, /error: 'Sync failed\. Open the Google Sheets Sync Log for details\.'/);
  assert.match(sheetsScript, /Logger\.log\('VFORGE SYNC FAILED: ' \+ message\)/);
  assert.match(sheetsScript, /writeSyncLog_\(ss, data \|\| \{\}, failureReceipt, message\)/);
});

test('public Google Sheets health endpoint does not disclose spreadsheet identifiers or report tabs', () => {
  const start = sheetsScript.indexOf('function doGet(e) {');
  const end = sheetsScript.indexOf('function doPost(e) {', start);
  const health = sheetsScript.slice(start, end);
  assert.doesNotMatch(health, /spreadsheetId: ss\.getId\(\)|spreadsheetName: ss\.getName\(\)|reportTabs:/);
});


test('Google Sheets sync records phase timings without changing report data', () => {
  for (const phase of ['lockWaitMs','validationMs','openSpreadsheetMs','snapshotMs','writeMs','verificationMs','protectionMs','signatureCheckpointMs','logMaintenanceMs','totalMs']) {
    assert.ok(sheetsScript.includes(phase), 'sync diagnostics must record ' + phase);
  }
  assert.match(sheetsScript, /receipt\.syncTimingsMs = syncTimings/);
  assert.match(sheetsScript, /VFORGE SYNC TIMINGS:/);
});


test('Google Sheets POST authenticates and validates before acquiring the global script lock', () => {
  const start = sheetsScript.indexOf('function doPost(e) {');
  const end = sheetsScript.indexOf('function reportSignature_', start);
  const post = sheetsScript.slice(start, end);
  const auth = post.indexOf('requireSyncToken_(data.authToken)');
  const validation = post.indexOf('validatePayload_(data)');
  const lock = post.indexOf('lock.waitLock(30000)');
  const changed = post.indexOf('getChangedReports_(data)');
  assert.ok(auth >= 0 && validation > auth && lock > validation && changed > lock,
    'unauthenticated requests must not acquire the global sync lock');
  assert.match(post, /Authenticate before taking the global script lock/);
});


test('pre-lock Sheets failures return a receipt without writing to the spreadsheet unlocked', () => {
  const start = sheetsScript.indexOf('function doPost(e) {');
  const end = sheetsScript.indexOf('function reportSignature_', start);
  const post = sheetsScript.slice(start, end);
  const guard = post.indexOf('if (!lockAcquired)');
  const firstUnlockedReturn = post.indexOf('return json_(preLockFailure)');
  const failureLog = post.indexOf('writeSyncLog_(ss, data || {}, failureReceipt, message)');
  assert.ok(guard >= 0 && firstUnlockedReturn > guard && failureLog > firstUnlockedReturn,
    'pre-lock failures must return before any spreadsheet failure-log write');
  assert.match(post, /Sync could not start safely/);
});
