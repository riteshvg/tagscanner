#!/usr/bin/env node
// Run: node --test scripts/verify-export-code.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const XLSX = require('../vendor/xlsx.full.min.js');

const root = path.join(__dirname, '..');
const displayScript = fs.readFileSync(path.join(root, 'display.js'), 'utf8');
const ruleScript = fs.readFileSync(path.join(root, 'vendor', 'rule.js'), 'utf8');
const csvStart = ruleScript.indexOf('function exportMainRulesTableToCSV()');
const csvEnd = ruleScript.indexOf('// True if string looks like a Launch data element ID', csvStart);
assert.ok(csvStart >= 0 && csvEnd > csvStart);

function exportContext(data) {
  const downloads = [];
  const alerts = [];
  const errors = [];
  const context = vm.createContext({
    XLSX,
    Blob,
    TextEncoder,
    sessionStorage: { getItem: key => data[key] || null },
    window: { parent: {} },
    document: {
      addEventListener() {},
      createElement: () => ({ click() {} }),
      body: { appendChild() {}, removeChild() {} }
    },
    URL: {
      createObjectURL(blob) { downloads.push(blob); return 'blob:export-test'; },
      revokeObjectURL() {}
    },
    setTimeout: callback => callback(),
    alert: message => alerts.push(message),
    console: { error: (...args) => errors.push(args) }
  });
  vm.runInContext(displayScript, context);
  vm.runInContext(ruleScript.slice(csvStart, csvEnd), context);
  return { context, downloads, alerts, errors };
}

async function readWorkbook(downloads) {
  assert.equal(downloads.length, 1);
  const bytes = await downloads[0].arrayBuffer();
  return XLSX.read(Buffer.from(bytes), { type: 'buffer' });
}

function sheetRows(workbook, name) {
  return XLSX.utils.sheet_to_json(workbook.Sheets[name], { header: 1, defval: '' });
}

const longSource = ' \n' + 'tracker.eVar1 = "quoted, value";\n'.repeat(120) + '// END OF SOURCE\n ';
const settings = {
  customSetup: { source: longSource },
  trackerProperties: { pageURL: 'D=g', eVars: [{ name: 'eVar1', value: '%Platform%' }] }
};

test('Excel Rules sheet preserves full nested settings and source/code across component types', async () => {
  const rule = {
    name: 'Click - Media Ad',
    enabled: false,
    events: [{ modulePath: 'core/src/lib/events/customCode.js', settings: { source: longSource } }],
    conditions: [{ modulePath: 'core/src/lib/conditions/customCode.js', settings: { code: longSource } }],
    actions: [{ modulePath: 'adobe-analytics/src/lib/actions/setVariables.js', settings }]
  };
  const original = JSON.stringify(rule);
  const { context, downloads, alerts } = exportContext({
    '_satellite._container.rules': JSON.stringify({ rules: [rule] })
  });
  context.exportFullXlsx();
  const rows = sheetRows(await readWorkbook(downloads), 'Rules');
  assert.equal(rows.length, 4);
  assert.equal(rows[1][1], 'No');
  assert.equal(rows[1][2], 'Event');
  assert.equal(rows[1][8], longSource);
  assert.equal(rows[2][2], 'Condition');
  assert.equal(rows[2][8], longSource);
  assert.equal(rows[3][2], 'Action');
  assert.equal(rows[3][9], JSON.stringify(settings));
  assert.deepEqual(JSON.parse(rows[3][9]), settings);
  assert.equal(JSON.stringify(rule), original);
  assert.deepEqual(alerts, []);
});

test('Excel data elements and extensions preserve full code and settings', async () => {
  const { context, downloads } = exportContext({
    '_satellite._container.dataElements': JSON.stringify({
      'Custom Code': {
        modulePath: 'core/src/lib/dataElements/customCode.js',
        settings: { source: longSource, ...settings }
      }
    }),
    '_satellite._container.extension': JSON.stringify({
      analytics: { displayName: 'Adobe Analytics', settings }
    })
  });
  context.exportFullXlsx();
  const workbook = await readWorkbook(downloads);
  const deRows = sheetRows(workbook, 'Data Elements');
  assert.equal(deRows[1][9], longSource);
  assert.equal(deRows[1][10], JSON.stringify(settings));
  assert.equal(sheetRows(workbook, 'Extensions')[1][4], JSON.stringify(settings));
});

test('Excel preserves code at the 32,767-character cell limit', async () => {
  const source = 'x'.repeat(32767);
  const { context, downloads, alerts } = exportContext({
    '_satellite._container.rules': JSON.stringify([
      { name: 'Large code', actions: [{ settings: { source } }] }
    ])
  });
  context.exportFullXlsx();
  assert.equal(sheetRows(await readWorkbook(downloads), 'Rules')[1][8], source);
  assert.deepEqual(alerts, []);
});

test('Excel reports oversized cells explicitly without downloading a partial report', () => {
  const { context, downloads, alerts, errors } = exportContext({
    '_satellite._container.rules': JSON.stringify([
      { name: 'Oversized code', actions: [{ settings: { source: 'x'.repeat(32768) } }] }
    ])
  });
  context.exportFullXlsx();
  assert.equal(downloads.length, 0);
  assert.equal(errors.length, 1);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0], /Export failed:.*32767/);
});

test('Rules CSV preserves long source, code and nested settings including multiline quoting', async () => {
  const csvSettings = [
    { source: longSource },
    { code: longSource },
    { ...settings, customSetup: { source: longSource + 'x'.repeat(33000) } }
  ];
  const { context, downloads, alerts } = exportContext({
    '_satellite._container.rules': JSON.stringify([
      { name: 'Click, "Media Ad"', actions: csvSettings.map(settings => ({ settings })) }
    ])
  });
  context.exportMainRulesTableToCSV();
  assert.equal(downloads.length, 1);
  const csv = await downloads[0].text();
  const workbook = XLSX.read(csv, { type: 'string', raw: true });
  const rows = sheetRows(workbook, workbook.SheetNames[0]);
  const headerIndex = rows.findIndex(row => row[0] === '#' && row[1] === 'Rule Name');
  assert.ok(headerIndex >= 0);
  csvSettings.forEach((settings, i) => {
    const row = rows[headerIndex + i + 1];
    assert.equal(row[1], 'Click, "Media Ad"');
    assert.equal(row[6], JSON.stringify(settings));
    assert.deepEqual(JSON.parse(row[6]), settings);
  });
  assert.deepEqual(alerts, []);
});
