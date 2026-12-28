#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

const root = path.join(__dirname, '..');
const script = fs.readFileSync(path.join(root, 'vendor/dataelement.js'), 'utf8');

function between(start, end) {
  const from = script.indexOf(start);
  const to = script.indexOf(end, from);
  assert.ok(from >= 0 && to > from);
  return script.slice(from, to);
}

function modalContext(rules, retrieve = () => { throw new Error('Unexpected retrieval'); }, stored = {}) {
  function node(tag) {
    return {
      tag, children: [], style: {}, attributes: {}, classes: new Set(),
      _text: '', _html: '',
      get textContent() { return this._text + this.children.map(child => child.textContent).join(''); },
      set textContent(value) { this.children = []; this._text = String(value); this._html = ''; },
      get innerHTML() { return this._html; },
      set innerHTML(value) { this.children = []; this._text = ''; this._html = value; },
      appendChild(child) {
        if (child.parent) child.parent.children = child.parent.children.filter(item => item !== child);
        child.parent = this;
        this.children.push(child);
        return child;
      },
      setAttribute(key, value) { this.attributes[key] = value; },
      get classList() { return { add: value => this.classes.add(value) }; }
    };
  }
  const nodes = Object.fromEntries(['ruleUsageModal', 'ruleUsageModalTitle', 'ruleUsageModalBody', 'deUsageModal', 'deUsageModalTitle', 'deUsageModalBody']
    .map(id => [id, node('div')]));
  const requests = [];
  const errors = [];
  const viewerCalls = [];
  const context = vm.createContext({
    dataElements: { Selected: { settings: {} } },
    sessionStorage: { getItem: key => JSON.stringify(key.endsWith('.dataElements') ? stored : rules) },
    document: {
      getElementById: id => nodes[id],
      createElement: node,
      createTextNode: text => Object.assign(node('#text'), { textContent: text })
    },
    chrome: { runtime: { sendMessage(message) {
      requests.push(message);
      return retrieve(message);
    } } },
    showDECodeModal: (...values) => viewerCalls.push(values),
    console: { error: (...values) => errors.push(values) }
  });
  context.window = context;
  vm.runInContext(fs.readFileSync(path.join(root, 'vendor/data-element-rule-refs.js'), 'utf8'), context);
  vm.runInContext([
    between('  function fetchRuleHostedCode(', '  function analyzeCodeWithoutAI('),
    between('  function deRefInSerializedJson(', '  // Normalize rules to array'),
    between('  function getRulesArray(', '  function showDECodeModal(')
  ].join('\n'), context);
  function all(tag) {
    const matches = [];
    function visit(element) {
      if (!tag || element.tag === tag) matches.push(element);
      element.children.forEach(visit);
    }
    visit(nodes.ruleUsageModalBody);
    visit(nodes.deUsageModalBody);
    return matches;
  }
  return { context, nodes, requests, errors, viewerCalls, all };
}

const url = 'https://assets.adobedtm.com/example/custom-code.js';
const hostedAction = { modulePath: 'core/src/lib/actions/customCode.js', settings: { source: url } };

test('rule usage shows complete configured values inline without View buttons or evaluation', async () => {
  const longValue = 'value-'.repeat(400) + 'END-OF-VALUE';
  const fixture = modalContext([{
    name: 'Inline',
    events: [{ modulePath: 'core/src/lib/events/directCall.js', settings: { identifier: '%Selected%' } }],
    conditions: [{ name: 'Compare', settings: { leftOperand: '%Selected%', rightOperand: longValue } }],
    actions: [
      { modulePath: 'adobe-analytics/actions/setVariables.js', settings: {
        trackerProperties: { eVars: [{ name: 'eVar1', value: '%Selected%' }], pageURL: 'D=g' }
      } },
      { modulePath: 'adobe-analytics/actions/sendBeacon.js', settings: { linkName: '%Selected%', type: 'other' } }
    ]
  }]);
  await fixture.context.openRuleUsageModal('Inline', 'Selected');
  assert.ok(fixture.all('button').every(button => button.textContent === 'Code viewer'));
  assert.equal(fixture.all('section').length, 4);
  assert.equal(fixture.all('pre').length, 0);
  const names = fixture.all('dt').map(element => element.textContent);
  assert.ok(names.includes('trackerProperties \u203a eVars \u203a eVar1') && names.includes('trackerProperties \u203a pageURL'));
  const settings = fixture.all('dd').map(element => element.innerHTML).join('\n');
  assert.ok(settings.includes(longValue));
  assert.match(settings, /D=g/);
  assert.match(settings, /other/);
  assert.match(settings, /<mark class="de-highlight">%Selected%<\/mark>/);
  assert.equal(fixture.requests.length, 0);
  assert.match(fixture.nodes.ruleUsageModalBody.textContent, /references are not evaluated/);
  fixture.all('button')[1].onclick();
  assert.ok(fixture.viewerCalls[0][1].includes(longValue));
});

test('inline custom code with quoted getVar is recognized and highlighted in serialized settings', async () => {
  const fixture = modalContext([{ name: 'Inline code', actions: [{
    name: 'Custom code', settings: { source: '_satellite.getVar("Selected"); window.executed = true;' }
  }] }]);
  await fixture.context.openRuleUsageModal('Inline code', 'Selected');
  assert.equal(fixture.all('pre').length, 1);
  assert.match(fixture.all('pre')[0].innerHTML, /<mark class="de-highlight">_satellite\.getVar/);
  assert.equal(fixture.context.executed, undefined);
  assert.equal(fixture.requests.length, 0);
});

test('hosted-only usage loads complete decoded code, highlights the reference and preserves provenance', async () => {
  let complete;
  const response = new Promise(resolve => { complete = resolve; });
  const fixture = modalContext([{ name: 'Hosted', actions: [hostedAction] }], () => response);
  const opening = fixture.context.openRuleUsageModal('Hosted', 'Selected');
  assert.ok(fixture.nodes.ruleUsageModal.classes.has('show'));
  assert.match(fixture.nodes.ruleUsageModalBody.textContent, /Loading hosted code/);
  assert.equal(fixture.requests[0].type, 'FETCH_HOSTED_CODE');
  const code = 'window.executed = true;\n_satellite.getVar("Selected");\n' +
    '/* long code */\n'.repeat(400) + 'console.log("<script>not markup</script>");\n// END-OF-CODE';
  complete({ success: true, code: '// Adobe hosted source\n_satellite.__registerScript("RC123", ' + JSON.stringify(code) + ');' });
  await opening;
  assert.equal(fixture.all('pre')[0].innerHTML, fixture.context.highlightDEInCode(code, 'Selected'));
  assert.match(fixture.all('pre')[0].innerHTML, /END-OF-CODE/);
  assert.match(fixture.all('pre')[0].innerHTML, /&lt;script&gt;/);
  assert.match(fixture.nodes.ruleUsageModalBody.textContent, /Used in 1 action/);
  assert.equal(fixture.all('a')[0].href, url);
  assert.equal(fixture.all('a')[0].title, url);
  assert.equal(fixture.context.executed, undefined);
  fixture.all('button')[0].onclick();
  assert.equal(fixture.viewerCalls[0][1], code);
});

test('mixed inline and hosted usage renders both and retrieves a shared URL only once', async () => {
  const fixture = modalContext([{ name: 'Mixed', actions: [
    { name: 'Set value', settings: { value: '%Selected%' } },
    hostedAction, hostedAction
  ] }], () => Promise.resolve({ success: true, code: 'return "%Selected%";' }));
  await fixture.context.openRuleUsageModal('Mixed', 'Selected');
  assert.equal(fixture.all('section').length, 3);
  assert.equal(fixture.all('pre').length, 2);
  assert.equal(fixture.requests.length, 1);
  assert.ok(fixture.all('pre').every(element => /return/.test(element.innerHTML)));
  assert.match(fixture.nodes.ruleUsageModalBody.textContent, /Used in 3 actions/);
});

test('retrieval failures remain visible and do not claim the data element is unused', async () => {
  for (const response of [
    () => Promise.resolve({ success: false, error: 'HTTP 403' }),
    () => Promise.reject(new Error('Connection failed')),
    () => Promise.resolve({ success: true })
  ]) {
    const fixture = modalContext([{ name: 'Failure', actions: [hostedAction] }], response);
    await fixture.context.openRuleUsageModal('Failure', 'Selected');
    const alert = fixture.all('p').find(element => element.attributes.role === 'alert');
    assert.match(alert.textContent, /Could not load hosted code:/);
    assert.match(fixture.nodes.ruleUsageModalBody.textContent, /usage could not be fully verified/);
    assert.equal(fixture.all('a')[0].href, url);
    assert.equal(fixture.errors.length, 1);
  }
});

test('no-reference cases distinguish successfully inspected sources from rules without hosted code', async () => {
  const fixture = modalContext([{ name: 'No match', actions: [hostedAction] }], () =>
    Promise.resolve({ success: true, code: 'return "unrelated";' }));
  await fixture.context.openRuleUsageModal('No match', 'Selected');
  assert.match(fixture.nodes.ruleUsageModalBody.textContent, /No literal reference to this data element/);
  assert.match(fixture.all('pre')[0].innerHTML, /unrelated/);
  assert.equal(fixture.all('details')[0].open, true);
  const empty = modalContext([{ name: 'Empty', actions: [] }]);
  await empty.context.openRuleUsageModal('Empty', 'Selected');
  assert.match(empty.nodes.ruleUsageModalBody.textContent, /No reference to this data element/);
  assert.equal(empty.requests.length, 0);
});

test('unrecognized or non-JSON wrappers preserve the full source instead of dropping code', async () => {
  const sources = [
    '_satellite.__registerScript("RC1", "return 1;");\n_satellite.__registerScript("RC2", "return 2;");',
    String.raw`_satellite.__registerScript("RC1", "return '\x41';");`
  ];
  for (const source of sources) {
    const fixture = modalContext([{ name: 'Wrapper', actions: [hostedAction] }], () =>
      Promise.resolve({ success: true, code: source }));
    await fixture.context.openRuleUsageModal('Wrapper', 'Selected');
    assert.equal(fixture.all('pre')[0].innerHTML, fixture.context.highlightDEInCode(source, 'Selected'));
    if (source.includes('\\x41')) assert.match(fixture.nodes.ruleUsageModalBody.textContent, /wrapper could not be decoded/);
  }
});

test('each part appears once, code is not escaped JSON and unrelated hosted code is collapsed', async () => {
  const source = 'function(e){"The Learning Project"==_satellite.getVar("Selected")&&e()}';
  const fixture = modalContext([{ name: 'Custom Code Rule',
    events: [{ modulePath: 'core/src/lib/events/customCode.js', settings: { source } }],
    actions: [hostedAction]
  }], () => Promise.resolve({ success: true, code: 'console.log("Trigger from a rule");' }));
  await fixture.context.openRuleUsageModal('Custom Code Rule', 'Selected');
  const text = fixture.nodes.ruleUsageModalBody.textContent;
  assert.match(text, /Used in 1 event/);
  assert.doesNotMatch(text, /None|customCode/);
  assert.equal(fixture.all('section').length, 2);
  assert.equal(fixture.all('pre')[0].innerHTML, fixture.context.highlightDEInCode(source, 'Selected'));
  const others = fixture.all('details')[0];
  assert.equal(others.hidden, false);
  assert.equal(others.open, false);
  assert.match(others.textContent, /doesn\u2019t use this data element \(1\)/);
  assert.equal(others.children.filter(child => child.tag === 'section').length, 1);
  fixture.all('button')[0].onclick();
  assert.equal(fixture.viewerCalls[0][1], source);
});

test('a data element popup shows values, code and hosted code like the rule popup', async () => {
  const source = 'return _satellite.getVar("Selected");';
  const fixture = modalContext([], () => Promise.resolve({ success: true, code: source }), {
    XDM: { modulePath: 'adobe-alloy/dist/lib/dataElements/xdmObject/index.js',
      settings: { data: { site: 'Main', cta: '%Selected%' } } },
    Code: { modulePath: 'core/src/lib/dataElements/customCode.js', settings: { source } },
    Hosted: { modulePath: 'core/src/lib/dataElements/customCode.js', settings: { source: url } }
  });
  const text = () => fixture.nodes.deUsageModalBody.textContent;
  await fixture.context.openDEUsageModal('XDM', 'Selected');
  assert.ok(fixture.nodes.deUsageModal.classes.has('show'));
  assert.equal(fixture.nodes.deUsageModalTitle.textContent, 'Where "Selected" is used');
  assert.match(text(), /Data element: XDM/);
  assert.match(text(), /Used in this data element\u2019s settings/);
  assert.match(text(), /XDM Object \u00b7 Web SDK/);
  assert.deepEqual(fixture.all('dt').map(item => item.textContent), ['data \u203a cta', 'data \u203a site']);
  assert.equal(fixture.all('dd')[0].innerHTML, '<mark class="de-highlight">%Selected%</mark>');

  for (const name of ['Code', 'Hosted']) {
    await fixture.context.openDEUsageModal(name, 'Selected');
    assert.match(text(), /Used in this data element\u2019s settings/);
    assert.equal(fixture.all('pre')[0].innerHTML, fixture.context.highlightDEInCode(source, 'Selected'));
  }
  assert.equal(fixture.requests.length, 1);

  await fixture.context.openDEUsageModal('Missing', 'Selected');
  assert.equal(fixture.nodes.deUsageModalTitle.textContent, 'Data element not found');
});

test('references stay highlighted when formatting changes quotes or wraps lines', () => {
  const { context } = modalContext([]);
  for (const code of ['_satellite.getVar("A (b) & c")', "_satellite.getVar(\n  'A (b) & c'\n)", '%A (b) & c%']) {
    assert.match(context.highlightDEInCode('x = ' + code + ';', 'A (b) & c'), /^x = <mark class="de-highlight">[\s\S]*<\/mark>;$/);
  }
});

test('the data elements page builds its table with each element\u2019s real settings', () => {
  const byId = {};
  function node(tag) {
    const own = { tag, children: [], style: {}, dataset: {}, childNodes: [], options: [] };
    return new Proxy(own, {
      get(target, key) {
        if (key in target) return target[key];
        if (key === 'classList') return { add() {}, remove() {}, toggle() {}, contains: () => false };
        if (key === 'appendChild') return child => { target.children.push(child); return child; };
        if (key === 'querySelectorAll') return () => [];
        if (key === 'querySelector' || key === 'closest') return () => null;
        if (key === 'getAttribute') return name => target[name] || null;
        if (key === 'setAttribute') return (name, value) => { target[name] = value; };
        if (typeof key === 'symbol') return undefined;
        if (/^(insert|remove|add|append|replace|prepend)/.test(key)) return (...args) => args[0];
        return key === 'innerHTML' || key === 'textContent' ? '' : null;
      }
    });
  }
  const stored = {
    '_satellite._container.dataElements': JSON.stringify({ 'Site Name': { modulePath: 'core/src/lib/dataElements/customCode.js', defaultValue: 'QA Default', storageDuration: 'session', cleanText: true, forceLowerCase: true, settings: { source: 'return 1' } } }),
    '_satellite._container.rules': JSON.stringify([{ name: 'Rule', events: [{ modulePath: 'core/src/lib/events/customCode.js', settings: { source: '_satellite.getVar("Site Name")' } }] }])
  };
  const storage = { getItem: key => stored[key] || null, setItem() {}, removeItem() {} };
  const context = {
    console, setTimeout, clearTimeout, URL, sessionStorage: storage, localStorage: storage,
    document: {
      readyState: 'complete', body: node('body'), head: node('head'), addEventListener() {},
      createElement: node, createTextNode: text => ({ textContent: text }), createDocumentFragment: () => node('fragment'),
      getElementById: id => byId[id] || (byId[id] = node(id)), querySelector: () => null, querySelectorAll: () => []
    }
  };
  context.window = context;
  context.parent = context;
  context.addEventListener = () => {};
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../vendor/initTableSorter.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../vendor/data-element-rule-refs.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../vendor/dataelement.js'), 'utf8'), context);
  assert.equal(byId.set_display.style.display, 'none');
  const table = byId.dataelement_details;
  const tbody = table.children.find(child => child.tag === 'tbody');
  assert.equal(tbody.children.filter(child => child.tag === 'tr').length, 1);
  const row = tbody.children.find(child => child.tag === 'tr');
  assert.deepEqual([...row._detailData.optionItems],
    ['Storage duration: session', 'Default value: QA Default', 'Clean text: Yes', 'Force lowercase: Yes']);
});

function codeViewer() {
  const nodes = {};
  function node(id) {
    const classes = new Set();
    const listeners = {};
    return {
      id, style: {}, hidden: false, textContent: '', listeners,
      classList: { add: name => classes.add(name), remove: name => classes.delete(name), contains: name => classes.has(name) },
      addEventListener(type, fn) { listeners[type] = fn; },
      appendChild(child) { nodes[child.id] = child; },
      insertBefore(child) { nodes[child.id] = child; },
      remove() { delete nodes[this.id]; },
      querySelector() { return this.close || (this.close = node('close')); }
    };
  }
  for (const id of ['deCodeModal', 'ruleUsageModal', 'deUsageModal', 'deCodeModalTitle', 'deCodeModalContent', 'deCodeModalCopyBtn', 'deCodeModalBackBtn']) nodes[id] = node(id);
  nodes.deCodeModalContent.parentElement = node('body');
  nodes.deCodeModalCopyBtn.parentElement = node('footer');
  const pending = [];
  const context = {
    console, window: {}, prettierPlugins: {}, highlightDEInCode: code => code,
    prettier: { format: () => new Promise(resolve => pending.push(resolve)) },
    document: {
      getElementById: id => nodes[id] || null,
      createElement: () => node(''),
      querySelector: () => ['ruleUsageModal', 'deUsageModal'].map(id => nodes[id]).find(item => item.classList.contains('show')) || null
    }
  };
  vm.createContext(context);
  const viewer = script.slice(script.indexOf('  function showDECodeModal('));
  vm.runInContext(viewer.slice(0, viewer.indexOf('\n  }\n') + 5), context);
  const helpers = script.slice(script.indexOf('function closeDERuleUsageModal('));
  const init = helpers.indexOf('function initDEModalCloseButtons(');
  vm.runInContext(helpers.slice(0, helpers.indexOf('\n}\n', init) + 3), context);
  context.initDEModalCloseButtons();
  return { context, nodes, pending, shown: id => nodes[id].classList.contains('show') };
}

test('Back returns from code to the usage popup, X closes both, and direct views have no Back', () => {
  for (const usage of ['ruleUsageModal', 'deUsageModal']) {
    const { context, nodes, shown } = codeViewer();
    context.showDECodeModal('Direct', '1');
    assert.equal(nodes.deCodeModalBackBtn.hidden, true);
    nodes[usage].classList.add('show');
    context.showDECodeModal('From usage', '1');
    assert.equal(nodes.deCodeModalBackBtn.hidden, false);
    nodes.deCodeModalBackBtn.listeners.click();
    assert.deepEqual([shown('deCodeModal'), shown(usage)], [false, true]);
    context.showDECodeModal('From usage', '1');
    nodes.deCodeModal.close.listeners.click();
    assert.deepEqual([shown('deCodeModal'), shown(usage)], [false, false]);
  }
});

test('late results from the previous item do not replace the code or explanation on screen', async () => {
  const { context, nodes, pending } = codeViewer();
  context.showDECodeModal('First', 'first');
  const firstBox = nodes.deCodeModalExplainBox;
  context.showDECodeModal('Second', 'second');
  pending[0]('first formatted');
  await new Promise(setImmediate);
  assert.equal(nodes.deCodeModalContent.textContent, 'second');
  assert.equal(nodes.deCodeModalCopyBtn._currentCode, 'second');
  assert.notEqual(nodes.deCodeModalExplainBox, firstBox);
  pending[1]('second formatted');
  await new Promise(setImmediate);
  assert.equal(nodes.deCodeModalContent.textContent, 'second formatted');
});
