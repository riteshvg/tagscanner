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

function modalContext(rules, retrieve = () => { throw new Error('Unexpected retrieval'); }) {
  function node(tag) {
    return {
      tag, children: [], style: {}, attributes: {}, classes: new Set(),
      _text: '', _html: '',
      get textContent() { return this._text + this.children.map(child => child.textContent).join(''); },
      set textContent(value) { this.children = []; this._text = String(value); this._html = ''; },
      get innerHTML() { return this._html; },
      set innerHTML(value) { this.children = []; this._text = ''; this._html = value; },
      appendChild(child) { this.children.push(child); return child; },
      setAttribute(key, value) { this.attributes[key] = value; },
      get classList() { return { add: value => this.classes.add(value) }; }
    };
  }
  const nodes = Object.fromEntries(['ruleUsageModal', 'ruleUsageModalTitle', 'ruleUsageModalBody']
    .map(id => [id, node('div')]));
  const requests = [];
  const errors = [];
  const viewerCalls = [];
  const context = vm.createContext({
    dataElements: { Selected: { settings: {} } },
    sessionStorage: { getItem: () => JSON.stringify(rules) },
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
    between('  function deRefInSerializedJson(', '  function getDataTypeLabel('),
    between('  function getRulesArray(', '  function showDECodeModal(')
  ].join('\n'), context);
  function all(tag) {
    const matches = [];
    function visit(element) {
      if (!tag || element.tag === tag) matches.push(element);
      element.children.forEach(visit);
    }
    visit(nodes.ruleUsageModalBody);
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
  assert.equal(fixture.all('pre').length, 4);
  const settings = fixture.all('pre').map(element => element.innerHTML).join('\n');
  assert.ok(settings.includes(longValue));
  assert.match(settings, /eVar1/);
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
  assert.match(fixture.nodes.ruleUsageModalBody.textContent, /Loading hosted source/);
  assert.equal(fixture.requests[0].type, 'FETCH_HOSTED_CODE');
  const code = 'window.executed = true;\n_satellite.getVar("Selected");\n' +
    '/* long code */\n'.repeat(400) + 'console.log("<script>not markup</script>");\n// END-OF-CODE';
  complete({ success: true, code: '// Adobe hosted source\n_satellite.__registerScript("RC123", ' + JSON.stringify(code) + ');' });
  await opening;
  assert.equal(fixture.all('pre')[0].innerHTML, fixture.context.highlightDEInCode(code, 'Selected'));
  assert.match(fixture.all('pre')[0].innerHTML, /END-OF-CODE/);
  assert.match(fixture.all('pre')[0].innerHTML, /&lt;script&gt;/);
  assert.match(fixture.nodes.ruleUsageModalBody.textContent, /reference found in hosted custom code/);
  assert.doesNotMatch(fixture.nodes.ruleUsageModalBody.textContent, /No inline reference found/);
  assert.equal(fixture.all('a')[0].href, url);
  assert.equal(fixture.all('a')[0].textContent, url);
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
  assert.equal(fixture.all('pre').length, 3);
  assert.equal(fixture.requests.length, 1);
  assert.match(fixture.all('pre')[0].innerHTML, /value/);
  assert.match(fixture.all('pre')[1].innerHTML, /return/);
  assert.match(fixture.all('pre')[2].innerHTML, /return/);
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
    assert.match(alert.textContent, /Could not load hosted source:/);
    assert.match(fixture.nodes.ruleUsageModalBody.textContent, /usage could not be fully verified/);
    assert.equal(fixture.all('a')[0].href, url);
    assert.equal(fixture.errors.length, 1);
  }
});

test('no-reference cases distinguish successfully inspected sources from rules without hosted code', async () => {
  const fixture = modalContext([{ name: 'No match', actions: [hostedAction] }], () =>
    Promise.resolve({ success: true, code: 'return "unrelated";' }));
  await fixture.context.openRuleUsageModal('No match', 'Selected');
  assert.match(fixture.nodes.ruleUsageModalBody.textContent, /No literal data element reference/);
  assert.match(fixture.all('pre')[0].innerHTML, /unrelated/);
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
