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
const workbookScript = fs.readFileSync(path.join(root, 'vendor/export-workbook.js'), 'utf8');
const popupScript = fs.readFileSync(path.join(root, 'popup.js'), 'utf8');
const toolbarStart = popupScript.indexOf('var exportInProgress = false;');
const toolbarEnd = popupScript.indexOf('//Assigning Values in popup', toolbarStart);
assert.ok(toolbarStart >= 0 && toolbarEnd > toolbarStart);
const ruleScript = fs.readFileSync(path.join(root, 'vendor', 'rule.js'), 'utf8');
const csvStart = ruleScript.indexOf('async function exportMainRulesTableToCSV()');
const csvEnd = ruleScript.indexOf('// True if string looks like a Launch data element ID', csvStart);
assert.ok(csvStart >= 0 && csvEnd > csvStart);

test('updated release notes appear after an earlier version was dismissed and each close control remembers dismissal', () => {
  const start = popupScript.indexOf('// Show release notes once per version');
  const end = popupScript.indexOf('(async () => {', start);
  assert.ok(start >= 0 && end > start);
  const script = popupScript.slice(start, end);
  const version = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8')).version;
  const key = 'ts_release_notes_shown_v' + version.replace(/\./g, '_');
  for (const closeControl of ['release-notes-close', 'release-notes-close-footer', 'release-notes-modal']) {
    const storage = { ts_release_notes_shown_v2_5_6: true, ts_release_notes_shown_v2_5_7: true };
    const nodes = {};
    for (const id of ['release-notes-modal', 'release-notes-close', 'release-notes-close-footer']) {
      nodes[id] = { style: { display: 'none' }, handlers: {},
        addEventListener(event, callback) { this.handlers[event] = callback; } };
    }
    const context = vm.createContext({
      chrome: { storage: { local: {
        get(requestedKey, callback) { callback({ [requestedKey]: storage[requestedKey] }); },
        set(values) { Object.assign(storage, values); }
      } } },
      document: { getElementById: id => nodes[id] }
    });
    vm.runInContext(script, context);
    const modal = nodes['release-notes-modal'];
    assert.equal(modal.style.display, 'flex');
    modal.handlers.click({ target: nodes['release-notes-close-footer'] });
    assert.equal(modal.style.display, 'flex', 'clicking inside the modal does not dismiss it');
    nodes[closeControl].handlers.click({ target: modal });
    assert.equal(modal.style.display, 'none');
    assert.equal(storage[key], true);
    vm.runInContext(script, context);
    assert.equal(modal.style.display, 'none', 'dismissed notes do not reopen');
  }
});

function exportContext(data) {
  const downloads = [];
  const alerts = [];
  const errors = [];
  const filenames = [];
  const timers = new Map();
  let timerId = 0;
  let now = 0;
  function advanceTime(milliseconds) {
    now += milliseconds;
    for (const [id, timer] of timers) {
      if (timer.at <= now) {
        timers.delete(id);
        timer.callback();
      }
    }
  }
  const nodes = [];
  function createNode() {
    const node = {
      style: {}, children: [], attributes: {}, handlers: {},
      click() { if (this.download) filenames.push(this.download); },
      appendChild(child) { this.children.push(child); },
      setAttribute(key, value) { this.attributes[key] = value; },
      addEventListener(event, callback) { this.handlers[event] = callback; },
      remove() { const index = nodes.indexOf(this); if (index >= 0) nodes.splice(index, 1); }
    };
    return node;
  }
  const context = vm.createContext({
    XLSX,
    Blob,
    TextEncoder,
    sessionStorage: { getItem: key => data[key] || null },
    window: { parent: {}, TagScannerAuth: {
      requireSignIn: async () => ({ sessionToken: 'test-token', userId: 'test-user' }),
      hasAnalyticsConsent: () => true
    } },
    document: {
      addEventListener() {},
      getElementById: id => nodes.find(node => node.id === id) || null,
      createElement: createNode,
      body: {
        appendChild(node) { nodes.push(node); },
        removeChild(node) { node.remove(); }
      }
    },
    URL: {
      createObjectURL(blob) { downloads.push(blob); return 'blob:export-test'; },
      revokeObjectURL() {}
    },
    setTimeout: (callback, delay) => {
      if (delay >= 8000) {
        const id = ++timerId;
        timers.set(id, { callback, at: now + delay });
        return id;
      }
      callback();
      return ++timerId;
    },
    clearTimeout: id => timers.delete(id),
    alert: message => alerts.push(message),
    console: { error: (...args) => errors.push(args) }
  });
  vm.runInContext(workbookScript, context);
  vm.runInContext(fs.readFileSync(path.join(root, 'vendor/export-builders.js'), 'utf8'), context);
  vm.runInContext(displayScript, context);
  vm.runInContext(ruleScript.slice(csvStart, csvEnd), context);
  return { context, downloads, alerts, errors, nodes, filenames, timers, advanceTime };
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

function toolbarContext(rules, dataElements = {}, extensions = {}) {
  const result = exportContext({});
  Object.assign(result.context, { rules, dataElements, extensions, propertyName: 'Test Property' });
  vm.runInContext(popupScript.slice(toolbarStart, toolbarEnd), result.context);
  return result;
}

function gatedExport(target) {
  if (target === 'toolbar') {
    const result = toolbarContext([{ name: 'Gated rule' }]);
    return { ...result, run: () => result.context.downloadXLSX() };
  }
  const result = exportContext({
    '_satellite._container.rules': JSON.stringify([{ name: 'Gated rule' }]),
    '_satellite._container.dataElements': JSON.stringify({ Test: { settings: { source: 'return 1;' } } }),
    '_satellite._container.extension': JSON.stringify({ core: { displayName: 'Core' } })
  });
  if (target === 'home') return { ...result, run: () => result.context.exportFullXlsx() };
  vm.runInContext(fs.readFileSync(path.join(root, 'vendor/export-components.js'), 'utf8'), result.context);
  return { ...result, run: () => result.context.TagScannerExport.exportComponent(target, true) };
}

test('toolbar sign-in notification re-pings with the same anonymous device ID and verified session', () => {
  const result = exportContext({ ts_device_id: 'existing-device' });
  const listeners = new Map();
  const pings = [];
  let session = null;
  result.context.window.addEventListener = (name, callback) => listeners.set(name, callback);
  result.context.localStorage = { getItem: () => session && JSON.stringify(session) };
  result.context.fetch = async (_, options) => { pings.push(JSON.parse(options.body)); };
  Object.assign(result.context, { scanHostname: 'example.test', propertyName: 'Test Property', envName: 'Production' });
  const start = popupScript.indexOf('function sendSessionPing(');
  const end = popupScript.indexOf("document.getElementById('property_name')", start);
  assert.ok(start >= 0 && end > start);
  vm.runInContext(popupScript.slice(start, end), result.context);
  session = { sessionToken: 'verified-token', expiresAt: Date.now() + 60000 };
  listeners.get('tagscanner-auth-changed')();
  assert.equal(pings.length, 2);
  assert.equal(pings[0].sessionToken, null);
  assert.equal(pings[1].sessionToken, 'verified-token');
  assert.equal(pings[0].clientId, 'existing-device');
  assert.equal(pings[1].clientId, pings[0].clientId);
  assert.equal(pings[1].propertyName, 'Test Property');
  assert.equal(pings[1].analyticsConsent, true);
  result.context.window.TagScannerAuth.hasAnalyticsConsent = () => false;
  listeners.get('tagscanner-auth-changed')();
  listeners.get('tagscanner-analytics-consent-changed')();
  assert.equal(pings.length, 2, 'withdrawal prevents further visit recording');
});

test('Data Element modal close buttons and backdrops work without inline CSP-blocked handlers', () => {
  const source = fs.readFileSync(path.join(root, 'vendor/dataelement.js'), 'utf8');
  const start = source.indexOf('function closeDERuleUsageModal()');
  const end = source.length;
  assert.ok(start > 0 && end > start);
  const nodes = {};
  for (const id of ['ruleUsageModal', 'deUsageModal', 'deCodeModal']) {
    let shown = true;
    const button = { addEventListener: (_, cb) => { button.click = cb; } };
    nodes[id] = {
      classList: { remove: value => { assert.equal(value, 'show'); shown = false; } },
      querySelector: () => button,
      addEventListener: (_, cb) => { nodes[id].click = cb; },
      get shown() { return shown; },
      button
    };
  }
  const context = vm.createContext({ document: { readyState: 'complete', getElementById: id => nodes[id] } });
  vm.runInContext(source.slice(start, end), context);
  for (const modal of Object.values(nodes)) {
    modal.click({ target: modal.button });
    assert.equal(modal.shown, true);
    modal.click({ target: modal });
    assert.equal(modal.shown, false);
    modal.button.click();
  }
});

test('legacy AA Variables reads the captured snapshot without injecting scripts or requiring an Analytics extension', () => {
  const nodes = new Map();
  const button = { addEventListener: (_, cb) => { button.click = cb; } };
  const context = vm.createContext({
    console,
    sessionStorage: { getItem: key => key === 'unique_launch_code' ? 'javascript:throw new Error("remote")' : null },
    document: {
      getElementById(id) {
        if (!nodes.has(id)) nodes.set(id, { style: {}, addEventListener: (_, cb) => { button.click = cb; } });
        return nodes.get(id);
      },
      getElementsByClassName: name => name === 'view_analytics_variables' ? [button] : [],
      getElementsByTagName: () => [],
      createElement: () => { throw new Error('Unexpected script or element injection'); }
    }
  });
  context.window = context;
  vm.runInContext(fs.readFileSync(path.join(root, 'vendor/generalPage.js'), 'utf8'), context);
  button.click();
  assert.equal(nodes.get('display_message').style.display, 'block');
  assert.equal(context._satellite._container.rules.length, 0);
});

for (const target of ['toolbar', 'home', 'rules', 'dataElements', 'extensions']) {
  test(target + ' download waits for sign-in and resumes only once after success', async () => {
    const result = gatedExport(target);
    let signedIn;
    let prompts = 0;
    let hostedCalls = 0;
    result.context.window.TagScannerAuth.requireSignIn = () => {
      prompts++;
      return new Promise(resolve => { signedIn = resolve; });
    };
    const includeHostedCode = result.context.TagScannerExport.includeHostedCode;
    result.context.TagScannerExport.includeHostedCode = (...args) => {
      hostedCalls++;
      return includeHostedCode(...args);
    };
    const pending = result.run();
    await result.run();
    assert.equal(prompts, 1);
    assert.equal(result.downloads.length, 0);
    assert.equal(hostedCalls, 0);
    signedIn({ sessionToken: 'verified-token', userId: 'verified-user' });
    await pending;
    assert.equal(result.downloads.length, 1);
    assert.equal(hostedCalls, 1);
  });

  test(target + ' cancelled or unavailable sign-in never downloads or fetches hosted code', async () => {
    const result = gatedExport(target);
    let hostedCalls = 0;
    let exportEvents = 0;
    result.context.window.TagScannerAnalytics = { track() { exportEvents++; } };
    result.context.TagScannerAnalytics = result.context.window.TagScannerAnalytics;
    result.context.TagScannerExport.includeHostedCode = () => { hostedCalls++; };
    result.context.window.TagScannerAuth.requireSignIn = async () => null;
    await result.run();
    assert.equal(result.errors.length, 0);
    result.context.window.TagScannerAuth.requireSignIn = async () => { throw new Error('Auth unavailable'); };
    await result.run();
    assert.equal(result.errors.length, 1);
    assert.equal(result.downloads.length, 0);
    assert.equal(exportEvents, 0);
    assert.equal(hostedCalls, 0);
    result.context.window.TagScannerAuth.requireSignIn = async () => ({ sessionToken: 'verified-token' });
    result.context.TagScannerExport.includeHostedCode = async () => ({ fetched: 0, failed: 0 });
    await result.run();
    assert.equal(result.downloads.length, 1);
  });
}

for (const target of ['summary', 'ai-report']) {
  test(target + ' PDF waits for sign-in and cancellation does not print or download', async () => {
    const result = exportContext({});
    let prints = 0;
    result.context.window.print = () => { prints++; };
    result.context.window.open = () => ({ focus() {}, print() { prints++; } });
    let run;
    const source = fs.readFileSync(path.join(root, 'vendor/' + target + '.js'), 'utf8');
    if (target === 'summary') {
      const start = source.indexOf("downloadBtn.addEventListener('click', async function () {");
      const end = source.indexOf('\n      });', start) + '\n      });'.length;
      assert.ok(start >= 0 && end > start);
      result.context.downloadBtn = { addEventListener(event, handler) { run = handler; } };
      vm.runInContext(source.slice(start, end), result.context);
    } else {
      const start = source.indexOf('async function downloadPDF()');
      const end = source.indexOf('\n  function init()', start);
      assert.ok(start >= 0 && end > start);
      result.context.lastReport = 'Test report';
      vm.runInContext(source.slice(start, end), result.context);
      run = () => result.context.downloadPDF();
    }
    result.context.window.TagScannerAuth.requireSignIn = async () => null;
    await run();
    assert.equal(prints, 0);
    assert.equal(result.downloads.length, 0);
    let signedIn;
    result.context.window.TagScannerAuth.requireSignIn = () => new Promise(resolve => { signedIn = resolve; });
    const pending = run();
    assert.equal(prints, 0);
    signedIn({ sessionToken: 'verified-token' });
    await pending;
    assert.equal(prints, 1);
  });
}

test('download pages load the shared auth gate before their download handlers', () => {
  for (const [page, handler] of [
    ['popup.html', 'popup.js'], ['display.html', 'display.js'],
    ['vendor/rule.html', 'export-components.js'], ['vendor/dataelement.html', 'export-components.js'],
    ['vendor/extension.html', 'export-components.js'], ['vendor/summary.html', 'summary.js'],
    ['vendor/scan.html', 'summary.js'], ['vendor/ai-report.html', 'ai-report.js'],
    ['vendor/generalPage.html', 'generalPage.js']
  ]) {
    const html = fs.readFileSync(path.join(root, page), 'utf8');
    const scripts = Array.from(html.matchAll(/<script\s+src="([^"]+)"/g), match => match[1].split('/').pop());
    const auth = scripts.indexOf('auth.js');
    assert.ok(auth >= 0 && auth < scripts.indexOf(handler), page);
  }
});

test('legacy variable CSV builds its download only after sign-in, not while browsing', async () => {
  const result = exportContext({});
  const area = result.context.document.createElement('div');
  result.context.download_button = [area];
  result.context.window.URL = result.context.URL;
  const source = fs.readFileSync(path.join(root, 'vendor/generalPage.js'), 'utf8');
  const start = source.indexOf('function downloadCSV(');
  const end = source.indexOf("set_display = document.getElementById('set_display');", start);
  vm.runInContext(source.slice(start, end), result.context);
  result.context.downloadCSV('Column\nValue', 'aa_variable.csv');
  assert.equal(result.downloads.length, 0);
  const button = area.children[0];
  result.context.window.TagScannerAuth.requireSignIn = async () => null;
  await button.handlers.click();
  assert.equal(result.downloads.length, 0);
  assert.equal(button.disabled, false);
  result.context.window.TagScannerAuth.requireSignIn = async () => ({ sessionToken: 'verified-token' });
  await button.handlers.click();
  assert.equal(result.downloads.length, 1);
  assert.equal(result.filenames[0], 'aa_variable.csv');
  assert.equal(button.disabled, false);
});

test('toolbar workbook preserves full component code, nested settings, data elements and extensions', async () => {
  const { context, downloads, alerts } = toolbarContext([{
    name: 'Click - Media Ad',
    events: [{ settings: { source: longSource } }],
    conditions: [{ settings: { code: longSource } }],
    actions: [{ settings }]
  }], { Custom: { settings: { code: longSource, ...settings } } },
  { analytics: { settings } });
  await context.downloadXLSX();
  const workbook = await readWorkbook(downloads);
  const summary = sheetRows(workbook, 'Rules Summary');
  assert.equal(summary[1][7], 'Yes');
  const components = sheetRows(workbook, 'Rule Components');
  assert.equal(components[0][7], 'Other Settings');
  assert.equal(components[1][6], longSource);
  assert.equal(components[2][6], longSource);
  assert.equal(components[3][5], 'Yes');
  assert.equal(components[3][6], longSource);
  assert.equal(components[3][7], JSON.stringify(settings));
  const elements = sheetRows(workbook, 'Data Elements');
  assert.equal(elements[1][9], longSource);
  assert.equal(elements[1][11], JSON.stringify(settings));
  assert.equal(sheetRows(workbook, 'Extensions')[1][9], JSON.stringify(settings));
  assert.deepEqual(alerts, []);
});

test('toolbar export preserves Excel cell boundary and splits oversized values losslessly', async () => {
  const source = 'x'.repeat(32767);
  const valid = toolbarContext([{ name: 'Large code', actions: [{ settings: { source } }] }]);
  await valid.context.downloadXLSX();
  assert.equal(sheetRows(await readWorkbook(valid.downloads), 'Rule Components')[1][6], source);
  const oversized = toolbarContext([{ name: 'Oversized code', actions: [{ settings: { source: source + 'x' } }] }]);
  await oversized.context.downloadXLSX();
  const workbook = await readWorkbook(oversized.downloads);
  const instructions = sheetRows(workbook, 'Instructions');
  assert.match(instructions.find(row => row[0] === 'Overflow in this workbook')[1], /1 oversized/);
  assert.match(instructions.find(row => row[0] === 'Reconstruct full text')[1], /NO added separators or line breaks/);
  assert.match(sheetRows(workbook, 'Rule Components')[1][6], /Overflow overflow-1/);
  const overflow = sheetRows(workbook, 'Overflow').slice(1);
  assert.deepEqual(overflow.map(row => row[4]), [1, 2]);
  assert.equal(overflow.map(row => row[7]).join(''), source + 'x');
  assert.equal(oversized.errors.length, 0);
  assert.equal(oversized.alerts.length, 0);
  const notice = oversized.nodes.find(node => node.id === 'tagscanner-export-notice');
  assert.equal(notice.attributes.role, 'status');
  assert.match(notice.children[0].textContent, /preserved as numbered parts/);
});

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
  await context.exportFullXlsx();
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
        defaultValue: 'none', storageDuration: 'session', cleanText: true, forceLowerCase: true,
        settings: { source: longSource, ...settings }
      }
    }),
    '_satellite._container.extension': JSON.stringify({
      analytics: { displayName: 'Adobe Analytics', settings }
    })
  });
  await context.exportFullXlsx();
  const workbook = await readWorkbook(downloads);
  const deRows = sheetRows(workbook, 'Data Elements');
  assert.deepEqual(deRows[1].slice(4, 8), ['session', 'none', 'Yes', 'Yes']);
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
  await context.exportFullXlsx();
  assert.equal(sheetRows(await readWorkbook(downloads), 'Rules')[1][8], source);
  assert.deepEqual(alerts, []);
});

test('Excel overflow preserves multiple source/settings values, whitespace and Unicode boundaries', async () => {
  const source = 'x'.repeat(32766) + '\u{1F600}' + '\n' + longSource.repeat(12);
  const oversizedSettings = { customSetup: { source }, trackerProperties: { pageURL: 'D=g' } };
  const { context, downloads, alerts, errors } = exportContext({
    '_satellite._container.rules': JSON.stringify([
      { name: 'Oversized code', actions: [{ settings: { source } }, { settings: oversizedSettings }] }
    ]),
    '_satellite._container.dataElements': JSON.stringify({ Custom: { settings: { code: source } } })
  });
  await context.exportFullXlsx();
  const workbook = await readWorkbook(downloads);
  const overflow = sheetRows(workbook, 'Overflow').slice(1);
  assert.match(sheetRows(workbook, 'Instructions').find(row => row[0] === 'Overflow in this workbook')[1], /3 oversized/);
  const rules = sheetRows(workbook, 'Rules');
  assert.match(rules[1][8], /overflow-1/);
  assert.match(rules[2][9], /overflow-2/);
  const expected = [source, JSON.stringify(oversizedSettings), source];
  expected.forEach((value, index) => {
    const parts = overflow.filter(row => row[0] === 'overflow-' + (index + 1));
    assert.equal(parts.map(row => row[7]).join(''), value);
    assert.ok(parts.every(row => row[7].length <= 32767));
    assert.deepEqual(parts.map(row => row[4]), parts.map((_, i) => i + 1));
    assert.ok(parts.every(row => row[5] === parts.length && row[6] === value.length));
  });
  assert.equal(overflow[0][1], 'Rules');
  assert.equal(overflow[0][2], 'I2');
  assert.equal(overflow[0][7].length, 32766);
  assert.equal(errors.length, 0);
  assert.equal(alerts.length, 0);
});

for (const toolbar of [false, true]) {
  test((toolbar ? 'toolbar' : 'home') + ' export errors appear in the UI without browser alerts or downloads', async () => {
    const result = toolbar ? toolbarContext([{ name: 'Test', actions: [{ settings: { source: 'return 1;' } }] }]) :
      exportContext({ '_satellite._container.rules': JSON.stringify([{ name: 'Test' }]) });
    result.context.XLSX = { ...XLSX, write() { throw new Error('Cannot create workbook'); } };
    if (toolbar) await result.context.downloadXLSX();
    else await result.context.exportFullXlsx();
    assert.equal(result.downloads.length, 0);
    assert.equal(result.alerts.length, 0);
    assert.equal(result.errors.length, 1);
    const notice = result.nodes.find(node => node.id === 'tagscanner-export-notice');
    assert.equal(notice.attributes.role, 'alert');
    assert.match(notice.children[0].textContent, /Cannot create workbook/);
  });
}

test('missing export data/library uses dismissible UI notices rather than browser alerts', async () => {
  const result = exportContext({});
  await result.context.exportFullXlsx();
  assert.match(result.nodes.find(node => node.id === 'tagscanner-export-notice').children[0].textContent, /No property data/);
  result.context.XLSX = undefined;
  await result.context.exportFullXlsx();
  assert.equal(result.nodes.filter(node => node.id === 'tagscanner-export-notice').length, 1);
  assert.match(result.nodes.find(node => node.id === 'tagscanner-export-notice').children[0].textContent, /library not loaded/);
  assert.equal(result.alerts.length, 0);
});

test('export success notices dismiss after 8 seconds and warnings/errors after 12 seconds', () => {
  for (const isError of [false, true]) {
    const result = exportContext({});
    result.context.TagScannerExport.showNotice('Export message', isError);
    const duration = isError ? 12000 : 8000;
    result.advanceTime(duration - 1);
    assert.ok(result.nodes.find(node => node.id === 'tagscanner-export-notice'));
    result.advanceTime(1);
    assert.ok(!result.nodes.find(node => node.id === 'tagscanner-export-notice'));
    assert.equal(result.timers.size, 0);
  }
});

test('replacing or manually dismissing a notice cancels its timer without dismissing later notices', () => {
  const result = exportContext({});
  const notices = result.context.TagScannerExport;
  notices.showNotice('First message', false);
  result.advanceTime(4000);
  notices.showNotice('Second message', false);
  assert.equal(result.timers.size, 1);
  result.advanceTime(4000);
  const second = result.nodes.find(node => node.id === 'tagscanner-export-notice');
  assert.equal(second.children[0].textContent, 'Second message');
  second.children[1].handlers.click();
  assert.equal(result.timers.size, 0);
  assert.ok(!result.nodes.find(node => node.id === 'tagscanner-export-notice'));
  notices.showNotice('Third message', false);
  result.advanceTime(4000);
  assert.equal(result.nodes.find(node => node.id === 'tagscanner-export-notice').children[0].textContent, 'Third message');
});

test('retrieval-progress notices stay visible until replaced by an auto-dismissed completion notice', () => {
  const result = exportContext({});
  result.context.TagScannerExport.showNotice('Retrieving hosted code', false, false);
  result.advanceTime(120000);
  assert.ok(result.nodes.find(node => node.id === 'tagscanner-export-notice'));
  assert.equal(result.timers.size, 0);
  result.context.TagScannerExport.showCompletion(0, { requested: 1, fetched: 1, failed: 0 });
  result.advanceTime(8000);
  assert.ok(!result.nodes.find(node => node.id === 'tagscanner-export-notice'));
});

test('success, error and progress notifications all have an accessible working close button', () => {
  const result = exportContext({});
  for (const [isError, autoDismiss] of [[false, true], [true, true], [false, false]]) {
    result.context.TagScannerExport.showNotice('Test notification', isError, autoDismiss);
    const notice = result.nodes.find(node => node.id === 'tagscanner-export-notice');
    const close = notice.children[1];
    assert.equal(close.type, 'button');
    assert.equal(close.attributes['aria-label'], 'Close notification');
    close.handlers.click();
    assert.equal(result.nodes.some(node => node.id === 'tagscanner-export-notice'), false);
    assert.equal(result.timers.size, 0);
  }
});

for (const toolbar of [false, true]) {
  test((toolbar ? 'toolbar' : 'home') + ' export preserves external source references and explains that script content is not embedded', async () => {
    const source = 'https://assets.adobedtm.com/example/custom-code.js';
    const rules = [{ name: 'External action', actions: [{ settings: { source, isExternal: true } }] }];
    const result = toolbar ? toolbarContext(rules) :
      exportContext({ '_satellite._container.rules': JSON.stringify(rules) });
    if (toolbar) await result.context.downloadXLSX();
    else await result.context.exportFullXlsx();
    const workbook = await readWorkbook(result.downloads);
    assert.equal(sheetRows(workbook, toolbar ? 'Rule Components' : 'Rules')[1][toolbar ? 6 : 8], source);
    assert.doesNotMatch(result.filenames[0], /include_custom_hosted_code/);
    const instructions = sheetRows(workbook, 'Instructions');
    assert.match(instructions.find(row => row[0] === 'External source URLs')[1], /only when Include hosted custom code is selected/);
    assert.match(instructions.find(row => row[0] === 'Overflow in this workbook')[1], /No oversized values/);
    assert.ok(!workbook.Sheets.Overflow);
    assert.equal(result.alerts.length, 0);
  });

  test((toolbar ? 'toolbar' : 'home') + ' opted-in export fetches hosted code once, preserves provenance and reports partial failures', async () => {
    const url = 'https://assets.adobedtm.com/example/custom-code.js';
    const failedUrl = 'https://assets.adobedtm.com/example/missing.js';
    const rules = [{ name: 'Hosted actions', actions: [url, url, failedUrl].map(source => ({ settings: { source } })) }];
    const result = toolbar ? toolbarContext(rules) :
      exportContext({ '_satellite._container.rules': JSON.stringify(rules) });
    result.nodes.push({ id: 'include-hosted-code', checked: true });
    const requests = [];
    const retrievedAt = '2026-12-26T07:00:00.000Z';
    const code = ' \n' + 'hostedCode();\n'.repeat(3000) + '// END\n ';
    result.context.chrome = { runtime: { sendMessage: async request => {
      requests.push(request.url);
      assert.equal(request.type, 'FETCH_HOSTED_CODE');
      return request.url === url ? { success: true, code, sourceUrl: url, retrievedAt } :
        { success: false, error: 'Hosted script returned HTTP 404.' };
    } } };
    if (toolbar) await result.context.downloadXLSX();
    else await result.context.exportFullXlsx();
    assert.deepEqual(requests.sort(), [url, failedUrl].sort());
    const workbook = await readWorkbook(result.downloads);
    assert.match(result.filenames[0], /_include_custom_hosted_code\.xlsx$/);
    const rows = sheetRows(workbook, toolbar ? 'Rule Components' : 'Rules');
    const headers = rows[0];
    const sourceIndex = headers.indexOf('Source URL');
    const statusIndex = headers.indexOf('Hosted Code Status');
    const timeIndex = headers.indexOf('Retrieved At (UTC)');
    const codeIndex = headers.indexOf('Code Snippet');
    assert.equal(rows[1][sourceIndex], url);
    assert.equal(rows[1][statusIndex], 'Retrieved');
    assert.equal(rows[1][timeIndex], retrievedAt);
    assert.match(rows[1][codeIndex], /overflow-1/);
    assert.equal(rows[3][sourceIndex], failedUrl);
    assert.match(rows[3][statusIndex], /Failed:.*404/);
    assert.equal(rows[3][timeIndex], '');
    assert.equal(rows[3][codeIndex], failedUrl);
    const overflow = sheetRows(workbook, 'Overflow');
    assert.equal(overflow.slice(1).filter(row => row[0] === 'overflow-1').map(row => row[7]).join(''), code);
    const notice = result.nodes.find(node => node.id === 'tagscanner-export-notice');
    assert.equal(notice.attributes.role, 'alert');
    assert.match(notice.children[0].textContent, /1 rows could not be retrieved/);
    assert.equal(result.alerts.length, 0);
  });

  test((toolbar ? 'toolbar' : 'home') + ' filename does not claim hosted code when every retrieval fails', async () => {
    const rules = [{ name: 'Unavailable hosted code', actions: [{
      settings: { source: 'https://assets.adobedtm.com/example/missing.js' }
    }] }];
    const result = toolbar ? toolbarContext(rules) :
      exportContext({ '_satellite._container.rules': JSON.stringify(rules) });
    result.nodes.push({ id: 'include-hosted-code', checked: true });
    result.context.chrome = { runtime: { sendMessage: async () => ({ success: false, error: 'HTTP 404' }) } };
    if (toolbar) await result.context.downloadXLSX();
    else await result.context.exportFullXlsx();
    assert.equal(result.downloads.length, 1);
    assert.doesNotMatch(result.filenames[0], /include_custom_hosted_code/);
  });
}

function hostedWorker(fetch, timers = {}) {
  let listener;
  const event = { addListener() {} };
  const context = vm.createContext({
    URL, AbortController, TextDecoder, fetch, console: { error() {} },
    setTimeout: timers.setTimeout || setTimeout, clearTimeout: timers.clearTimeout || clearTimeout,
    chrome: {
      action: { onClicked: event },
      windows: { onRemoved: event },
      runtime: {
        id: 'test-extension', onStartup: event,
        getURL: name => 'chrome-extension://test-extension/' + name,
        onMessage: { addListener(value) { listener = value; } }
      }
    }
  });
  vm.runInContext(fs.readFileSync(path.join(root, 'service_worker.js'), 'utf8'), context);
  return { context, listener };
}

function hostedResponse(body, options = {}) {
  const response = new Response(body, { status: options.status || 200,
    headers: options.headers || { 'content-type': 'application/javascript' } });
  Object.defineProperty(response, 'url', { value: options.url || 'https://assets.adobedtm.com/example/code.js' });
  return response;
}

test('hosted retrieval accepts trusted script text without cookies, redirects or execution', async () => {
  const code = '\uFEFF window.shouldNotExecute = true;\n';
  const { context } = hostedWorker(async (url, options) => {
    assert.equal(url, 'https://assets.adobedtm.com/example/code.js');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    assert.equal(options.referrerPolicy, 'no-referrer');
    assert.equal(options.cache, 'no-store');
    return hostedResponse(code);
  });
  const result = await context.fetchHostedCode('https://assets.adobedtm.com/example/code.js');
  assert.equal(result.code, code);
  assert.match(result.retrievedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(context.shouldNotExecute, undefined);
});

test('hosted retrieval rejects untrusted URLs before making a network request', async () => {
  let calls = 0;
  const { context } = hostedWorker(async () => { calls++; throw new Error('Unexpected network request'); });
  for (const url of [
    'http://assets.adobedtm.com/a.js', 'https://assets.adobedtm.com.attacker.test/a.js',
    'https://other.adobedtm.com/a.js', 'https://user:password@assets.adobedtm.com/a.js',
    'https://assets.adobedtm.com:8443/a.js', 'https://assets.adobedtm.com/a.html',
    'https://assets.adobedtm.com/a.js#fragment', 'not a URL'
  ]) await assert.rejects(context.fetchHostedCode(url));
  assert.equal(calls, 0);
});

test('hosted retrieval rejects HTTP errors, non-script content, bad final URLs and oversized responses', async () => {
  const responses = [
    hostedResponse('missing', { status: 404 }),
    hostedResponse('<html>login</html>', { headers: { 'content-type': 'text/html' } }),
    hostedResponse('<html>login</html>', { headers: {} }),
    hostedResponse('code', { url: 'https://untrusted.test/a.js' }),
    hostedResponse('code', { headers: { 'content-length': String(2 * 1024 * 1024 + 1) } }),
    hostedResponse(new Uint8Array(2 * 1024 * 1024 + 1)),
    hostedResponse('')
  ];
  const { context } = hostedWorker(async () => responses.shift());
  for (const message of [/HTTP 404/, /not JavaScript/, /looks like HTML/, /Only HTTPS/, /2 MiB/, /2 MiB/, /empty/]) {
    await assert.rejects(context.fetchHostedCode('https://assets.adobedtm.com/example/code.js'), message);
  }
});

test('hosted retrieval timeouts are reported explicitly', async () => {
  const { context } = hostedWorker(async (_, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
  }), { setTimeout: callback => setTimeout(callback, 0) });
  await assert.rejects(context.fetchHostedCode('https://assets.adobedtm.com/example/code.js'), /timed out after 10 seconds/);
});

test('hosted retrieval message handler only accepts this extension export pages', async () => {
  let calls = 0;
  const { listener } = hostedWorker(async () => { calls++; return hostedResponse('return 1;'); });
  const message = { type: 'FETCH_HOSTED_CODE', url: 'https://assets.adobedtm.com/example/code.js' };
  for (const sender of [
    { id: 'test-extension', url: 'https://example.test/' },
    { id: 'different-extension', url: 'chrome-extension://test-extension/popup.html' },
    { id: 'test-extension', url: 'chrome-extension://test-extension/vendor/history.html' }
  ]) {
    let response;
    assert.equal(listener(message, sender, value => { response = value; }), false);
    assert.equal(response.success, false);
  }
  assert.equal(calls, 0);
  const response = await new Promise(resolve => {
    assert.equal(listener(message, { id: 'test-extension', url: 'chrome-extension://test-extension/display.html' }, resolve), true);
  });
  assert.equal(response.success, true);
  assert.equal(response.code, 'return 1;');
  assert.equal(calls, 1);
});

for (const component of ['rules', 'dataElements', 'extensions']) {
  test(component + ' page exports through an accessible Excel icon and preserves the hosted-code selection', async () => {
    const result = exportContext({
      '_satellite._container.rules': JSON.stringify([{ name: 'Test rule' }]),
      '_satellite._container.dataElements': JSON.stringify({ Test: { settings: { source: 'return 1;' } } }),
      '_satellite._container.extension': JSON.stringify({ core: { displayName: 'Core' } })
    });
    const area = result.context.document.createElement('div');
    result.context.document.querySelector = () => area;
    let mount;
    result.context.document.addEventListener = (event, callback) => {
      assert.equal(event, 'DOMContentLoaded'); mount = callback;
    };
    result.context.location = { pathname: '/vendor/' + ({
      rules: 'rule.html', dataElements: 'dataelement.html', extensions: 'extension.html'
    })[component] };
    vm.runInContext(fs.readFileSync(path.join(root, 'vendor/export-components.js'), 'utf8'), result.context);
    mount();
    assert.equal(area.children.length, 1);
    const group = area.children[0];
    const button = group.children.find(child => child.type === 'button');
    assert.ok(button);
    assert.equal(group.children.filter(child => child.type === 'button').length, 1);
    assert.match(button.attributes['aria-label'], /as Excel \(\.xlsx\)/);
    assert.equal(button.children[0].className, 'fas fa-file-excel');
    assert.equal(button.children[0].attributes['aria-hidden'], 'true');
    const label = group.children.find(child => child.children.some(node => node.type === 'checkbox'));
    assert.equal(Boolean(label), component !== 'extensions');
    if (label) label.children[0].checked = true;
    let hostedSelection;
    const includeHostedCode = result.context.TagScannerExport.includeHostedCode;
    result.context.TagScannerExport.includeHostedCode = (workbook, selected) => {
      hostedSelection = selected;
      return includeHostedCode(workbook, selected);
    };
    await button.handlers.click();
    assert.equal(Boolean(hostedSelection), component !== 'extensions');
    assert.equal(result.downloads.length, 1);
    assert.equal(button.disabled, false);
    assert.equal(result.alerts.length, 0);
  });

  test(component + ' Excel export matches the full toolbar report layout with Instructions and lossless Overflow', async () => {
    const source = ' \n' + 'componentCode();\n'.repeat(2200) + '// END\n ';
    const rules = [{ name: 'Matching report', actions: [{ modulePath: 'core/src/lib/actions/customCode.js', settings: { source } }] }];
    const dataElements = { Custom: { modulePath: 'core/src/lib/dataElements/customCode.js', settings: { source } } };
    const extensions = { core: { displayName: 'Core', settings: { source } } };
    const full = toolbarContext(rules, dataElements, extensions);
    await full.context.downloadXLSX();
    const fullWorkbook = await readWorkbook(full.downloads);
    const partial = exportContext({
      '_satellite._container.rules': JSON.stringify(rules),
      '_satellite._container.dataElements': JSON.stringify(dataElements),
      '_satellite._container.extension': JSON.stringify(extensions),
      launch_property_name: 'Test Property'
    });
    vm.runInContext(fs.readFileSync(path.join(root, 'vendor/export-components.js'), 'utf8'), partial.context);
    await partial.context.TagScannerExport.exportComponent(component, false);
    const workbook = await readWorkbook(partial.downloads);
    const names = component === 'rules' ? ['Rules Summary', 'Rule Components'] :
      component === 'dataElements' ? ['Data Elements'] : ['Extensions'];
    assert.deepEqual(workbook.SheetNames, names.concat(['About', 'Overflow', 'Instructions']));
    names.forEach(name => {
      const fullRows = sheetRows(fullWorkbook, name);
      const rows = sheetRows(workbook, name);
      assert.deepEqual(rows[0], fullRows[0]);
      rows.slice(1).forEach((row, index) => {
        row.forEach((value, column) => {
          if (String(value).startsWith('[Overflow ')) assert.ok(String(fullRows[index + 1][column]).startsWith('[Overflow '));
          else assert.equal(value, fullRows[index + 1][column]);
        });
      });
    });
    const parts = sheetRows(workbook, 'Overflow').slice(1);
    assert.equal(parts.map(row => row[7]).join(''), component === 'extensions' ? JSON.stringify({ source }) : source);
    assert.equal(partial.alerts.length, 0);
    assert.equal(partial.errors.length, 0);
    assert.match(partial.filenames[0], /\.xlsx$/);
  });
}

test('component Excel export retrieves hosted code and retains descriptive filenames', async () => {
  const url = 'https://assets.adobedtm.com/example/code.js';
  const result = exportContext({
    '_satellite._container.rules': JSON.stringify([{ name: 'Hosted rule', actions: [{ settings: { source: url } }] }])
  });
  vm.runInContext(fs.readFileSync(path.join(root, 'vendor/export-components.js'), 'utf8'), result.context);
  result.context.chrome = { runtime: { sendMessage: async () => ({
    success: true, code: 'return 1;', retrievedAt: '2026-12-26T07:00:00.000Z'
  }) } };
  await result.context.TagScannerExport.exportComponent('rules', true);
  const workbook = await readWorkbook(result.downloads);
  const rows = sheetRows(workbook, 'Rule Components');
  assert.equal(rows[1][6], 'return 1;');
  assert.equal(rows[1][rows[0].indexOf('Source URL')], url);
  assert.equal(result.filenames[0], 'rules_export_include_custom_hosted_code.xlsx');
});

test('component Excel export shows missing or malformed snapshot errors without downloads', async () => {
  for (const raw of [null, '{invalid']) {
    const result = exportContext({ '_satellite._container.rules': raw });
    vm.runInContext(fs.readFileSync(path.join(root, 'vendor/export-components.js'), 'utf8'), result.context);
    await result.context.TagScannerExport.exportComponent('rules', false);
    assert.equal(result.downloads.length, 0);
    assert.equal(result.alerts.length, 0);
    assert.equal(result.errors.length, 1);
    assert.equal(result.nodes.find(node => node.id === 'tagscanner-export-notice').attributes.role, 'alert');
  }
});

test('hosted export attempts all URLs beyond the former cap while bounding concurrency', async () => {
  const rules = [{ name: 'Many hosted actions', actions: Array.from({ length: 106 }, (_, i) => ({
    settings: { source: 'https://assets.adobedtm.com/example/' + i + '.js' }
  })) }];
  const result = toolbarContext(rules);
  result.nodes.push({ id: 'include-hosted-code', checked: true });
  let calls = 0, active = 0, maxActive = 0;
  result.context.chrome = { runtime: { sendMessage: async () => {
    calls++;
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return { success: true, code: 'return 1;', retrievedAt: '2026-12-26T07:00:00.000Z' };
  } } };
  await result.context.downloadXLSX();
  assert.equal(calls, 106);
  assert.ok(maxActive <= 3);
  const rows = sheetRows(await readWorkbook(result.downloads), 'Rule Components');
  const statusColumn = rows[0].indexOf('Hosted Code Status');
  assert.ok(rows.slice(1).every(row => row[statusColumn] === 'Retrieved'));
  assert.equal(rows[106][6], 'return 1;');
  assert.equal(rows[106][rows[0].indexOf('Source URL')], 'https://assets.adobedtm.com/example/105.js');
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
  await context.exportMainRulesTableToCSV();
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
