'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { apply, libraryUrl, readCredentials, testPages } = require('./create-qa-property.js');
const definition = require('../qa/property-definition.js');

const credentials = { clientId: 'client', clientSecret: 'top-secret', orgId: 'org', scopes: 'openid' };
const response = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });

// Minimal in-memory Reactor API that rejects unknown routes.
function fakeAdobe({ buildStatus = 'succeeded', throttleOnce = false, omit, rejectExtension } = {}) {
  let next = 1;
  const store = { companies: [{ id: 'CO1', type: 'companies', attributes: { name: 'Sandbox' } }], properties: [],
    extensions: [], data_elements: [], rules: [], rule_components: [], hosts: [], environments: [], libraries: [], builds: [] };
  const offered = (extension, type) => [...definition.dataElements, ...definition.rules.flatMap(rule => rule.components)]
    .filter(item => item.extension === extension && item.type === type)
    .map(item => ({ id: `${extension}::${type}::${item.name}` })).filter(item => item.id !== omit);
  store.extension_packages = definition.extensions.map(({ name }) => ({ id: `EP-${name}`, type: 'extension_packages', attributes: {
    name, platform: 'web', availability: 'public', data_elements: offered(name, 'dataElements'),
    events: offered(name, 'events'), conditions: offered(name, 'conditions'), actions: offered(name, 'actions')
  } }));
  const writes = [];
  const libraryContents = {};

  function insert(type, data, parent) {
    const item = { id: `${type}-${next++}`, type, parent, relationships: data.relationships || {}, attributes: { ...data.attributes } };
    if (type === 'properties') {
      item.meta = { rights: ['develop', 'manage_extensions', 'manage_environments'] };
      store.extensions.push({ id: 'EX-core', type: 'extensions', parent: item.id, attributes: { name: 'core', settings: '{}' } });
    }
    if (type === 'extensions') item.attributes.name = data.relationships.extension_package.data.id.replace('EP-', '');
    if (type === 'libraries') item.attributes.state = 'development';
    if (type === 'environments') Object.assign(item.attributes, { path: 'https://assets.adobedtm.com', library_path: 'a/b', library_name: 'launch-x-development.min.js' });
    if (type === 'rule_components') item.parent = data.relationships.rules.data[0].id;
    if (type === 'builds') item.attributes.status = 'pending';
    store[type].push(item);
    return item;
  }

  async function fetch(address, options = {}) {
    const url = new URL(address);
    if (url.hostname === 'ims-na1.adobelogin.com') return response(200, { access_token: 'token-value' });
    if (url.hostname === 'assets.adobedtm.com') return response(200, {});
    assert.equal(url.origin, 'https://reactor.adobe.io');
    if (throttleOnce) { throttleOnce = false; return response(429, {}); }
    const [type, id, child, relation] = url.pathname.slice(1).split('/');
    const data = options.body && JSON.parse(options.body).data;
    if (options.method !== 'GET') writes.push({ method: options.method, path: url.pathname, data });
    const found = id && store[type].find(item => item.id === id);
    if (id) assert.ok(found, `unknown ${url.pathname}`);
    if (options.method === 'GET') {
      if (id && !child) {
        if (type === 'builds') found.attributes.status = buildStatus;
        return response(200, { data: found });
      }
      const items = child ? store[child].filter(item => (item.parent || 'CO1') === id) : store[type];
      const page = Number(url.searchParams.get('page[number]'));
      return response(200, { data: items.slice((page - 1) * 3, page * 3), meta: { pagination: { next_page: page * 3 < items.length ? page + 1 : null } } });
    }
    if (child === 'relationships') {
      if (relation === 'environment') found.relationships.environment = { data };
      else libraryContents[relation] = data;
      return response(200, { data });
    }
    if (rejectExtension && data?.relationships?.extension_package?.data.id === `EP-${rejectExtension}`) {
      return response(422, { errors: [{ detail: 'settings are invalid' }] });
    }
    if (options.method === 'POST') return response(201, { data: insert(child, data || {}, id) });
    if (options.method === 'DELETE') { store[type].splice(store[type].indexOf(found), 1); return { ...response(204), text: async () => '' }; }
    if (data.meta?.action === 'revise') return response(200, { data: { id: `${id}-r1`, type, attributes: { ...found.attributes, revision_number: 1 } } });
    Object.assign(found.attributes, data.attributes);
    return response(200, { data: found });
  }
  return { fetch, store, writes, libraryContents };
}

const run = (adobe, lines = []) => apply(credentials, { fetch: adobe.fetch, sleep: async () => {}, log: line => lines.push(line) });

test('creates the whole property and builds revisions to Development only', async () => {
  const adobe = fakeAdobe({ throttleOnce: true });
  const lines = [];
  const result = await run(adobe, lines);
  assert.equal(result.libraryUrl, 'https://assets.adobedtm.com/a/b/launch-x-development.min.js');
  assert.equal(adobe.store.data_elements.length, definition.dataElements.length);
  assert.equal(adobe.store.rules.length, definition.rules.length);
  assert.equal(adobe.store.rule_components.length, definition.rules.flatMap(rule => rule.components).length);
  assert.equal(adobe.libraryContents.rules.length, definition.rules.length);
  assert.ok(Object.values(adobe.libraryContents).flat().every(item => item.id.endsWith('-r1')));
  assert.deepEqual(adobe.store.environments.map(item => item.attributes.stage), ['development']);
  assert.ok(!adobe.writes.some(write => /submit|approve|publish|reject/.test(JSON.stringify(write.data?.meta || ''))));
  assert.doesNotMatch(lines.join('\n'), /top-secret|token-value/);
});

test('a second run creates nothing new and restores edited or extra items', async () => {
  const adobe = fakeAdobe();
  await run(adobe);
  const count = type => adobe.store[type].length;
  const before = ['properties', 'extensions', 'data_elements', 'rules', 'rule_components', 'hosts', 'environments', 'libraries'].map(count);
  const edited = adobe.store.data_elements.find(item => item.attributes.name === 'QA Unused');
  edited.attributes.settings = '{"value":"changed by hand"}';
  adobe.store.rule_components.push({ id: 'RC-extra', type: 'rule_components', parent: adobe.store.rules[0].id, attributes: { name: 'extra' } });
  adobe.writes.length = 0;
  await run(adobe);
  assert.deepEqual(['properties', 'extensions', 'data_elements', 'rules', 'rule_components', 'hosts', 'environments', 'libraries'].map(count), before);
  assert.deepEqual(JSON.parse(edited.attributes.settings), { value: 'unused-value' });
  assert.deepEqual(adobe.writes.filter(write => write.method === 'DELETE').map(write => write.path), ['/rule_components/RC-extra']);
});

test('refuses a same-named property it did not create', async () => {
  const adobe = fakeAdobe();
  adobe.store.properties.push({ id: 'PR-other', type: 'properties', parent: 'CO1', attributes: { name: definition.PROPERTY_NAME } });
  adobe.store.rules.push({ id: 'RL-other', type: 'rules', parent: 'PR-other', attributes: { name: 'Client rule' } });
  await assert.rejects(run(adobe), /not created by this script/);
  assert.equal(adobe.writes.length, 0);
});

test('stops before any write when the company or an extension type does not match', async () => {
  const several = fakeAdobe();
  several.store.companies.push({ id: 'CO2', type: 'companies', attributes: { name: 'Client' } });
  await assert.rejects(run(several), /ADOBE_COMPANY_ID to one of: CO1 \(Sandbox\), CO2 \(Client\)/);
  const outdated = fakeAdobe({ omit: 'adobe-analytics::actions::send-beacon' });
  await assert.rejects(run(outdated), /send-beacon is not offered/);
  assert.equal(several.writes.length + outdated.writes.length, 0);
});

test('links the Web SDK action to the created variable and sends data element options', async () => {
  const adobe = fakeAdobe();
  await run(adobe);
  const element = name => adobe.store.data_elements.find(item => item.attributes.name === name);
  const update = adobe.store.rule_components.find(item => item.attributes.name.endsWith('update-variable'));
  assert.equal(JSON.parse(update.attributes.settings).dataElementId, element('QA Web SDK Variable').id);
  const { default_value, storage_duration, clean_text, force_lower_case } = element('QA Options').attributes;
  assert.deepEqual([default_value, storage_duration, clean_text, force_lower_case], ['QA Default', 'session', true, true]);
});

test('still builds the property without an optional extension', async () => {
  for (const options of [{ omit: 'adobe-alloy::actions::set-consent' }, { rejectExtension: 'adobe-alloy' }]) {
    const adobe = fakeAdobe(options);
    const lines = [];
    await run(adobe, lines);
    const needsAlloy = item => item.extension === 'adobe-alloy';
    assert.equal(adobe.store.data_elements.length, definition.dataElements.filter(item => !needsAlloy(item)).length);
    assert.equal(adobe.store.rules.length, definition.rules.filter(rule => !rule.components.some(needsAlloy)).length);
    assert.match(lines.join('\n'), /WARNING: skipped adobe-alloy[^]*skipped: QA XDM Object[^]*skipped: QA 22/);
  }
  await assert.rejects(run(fakeAdobe({ rejectExtension: 'adobe-analytics' })), /settings are invalid/);
});

function qaUsage() {
  const scope = {};
  new Function('window', fs.readFileSync(path.join(__dirname, '../vendor/data-element-rule-refs.js'), 'utf8'))(scope);
  const { getDENamesReferencedInRule } = scope.TagScannerDataElementRefs;
  const elements = Object.fromEntries(definition.dataElements.map(({ label, settings }) => [label, { settings }]));
  const usedBy = {};
  for (const rule of definition.rules.filter(item => item.enabled !== false)) {
    const of = type => rule.components.filter(item => item.type === type)
      .map(item => ({ modulePath: item.name === 'data-element-change' ? 'core/dataElementChange.js' : item.name, settings: item.settings }));
    getDENamesReferencedInRule({ name: rule.name, events: of('events'), conditions: of('conditions'), actions: of('actions') }, elements)
      .forEach(name => (usedBy[name] ||= []).push(rule.name.slice(0, 5)));
  }
  return { elements, usedBy };
}

test('TagScanner finds the usage each QA item promises', () => {
  const { elements, usedBy } = qaUsage();
  for (const label of Object.keys(elements).filter(name => name.startsWith('QA Ref '))) assert.deepEqual(usedBy[label], ['QA 18'], label);
  assert.ok(usedBy['QA Status'].includes('QA 06'));
  assert.equal(usedBy['QA Unused'], undefined);
  assert.equal(usedBy['QA Page Value 1'].length, 24);
  assert.equal(usedBy['QA Page Value 20'].length, 1);
  assert.ok(definition.rules.length > 30 && definition.dataElements.length > 30, 'three pages of 15 rows');
});

test('TagScanner finds a double-quoted dynamic qsp_ lookup', () => {
  assert.ok(qaUsage().usedBy.qsp_campaign?.includes('QA 19'));
});

test('reports a failed build and missing credentials', async () => {
  await assert.rejects(run(fakeAdobe({ buildStatus: 'failed' })), /ended as "failed"/);
  assert.throws(() => readCredentials({ ADOBE_CLIENT_ID: 'x' }), /ADOBE_CLIENT_SECRET, ADOBE_ORG_ID/);
});

test('large code samples pass the old and Excel limits with their end markers', () => {
  const source = (rule, index) => definition.rules.find(item => item.name.startsWith(rule)).components[index].settings;
  const long = source('QA 01', 1).customSetup.source;
  const overflow = source('QA 02', 1).customSetup.source;
  const hosted = source('QA 03', 1).source;
  assert.ok(long.length > 5000 && long.length < 32767 && long.includes('SETUP-END'));
  assert.ok(overflow.length > 32767 && overflow.includes('OVERFLOW-END'));
  assert.ok(hosted.length > 5000 && hosted.includes('HOSTED-END'));
  for (const code of [long, overflow, hosted]) assert.doesNotThrow(() => new Function('s', '_satellite', code));
});

test('test pages block analytics and only accept Adobe-hosted libraries', () => {
  const url = 'https://assets.adobedtm.com/a/b/launch.min.js';
  const pages = testPages(url);
  assert.ok(Object.values(pages).every(html => html.includes("img-src 'self' data:; connect-src 'self'")));
  assert.ok(pages['index.html'].includes(url) && pages['late.html'].includes(url) && !pages['no-tags.html'].includes('adobedtm'));
  assert.equal(libraryUrl({ path: 'assets.adobedtm.com', library_path: '/a/b/', library_name: 'launch.min.js' }), url);
  assert.ok(pages['index.html'].includes('data-track="qa-hosted"') && !pages['index.html'].includes('qa-disabled'));
  assert.ok(pages['index.html'].includes('&lt;b>markup') && !pages['index.html'].includes('<b>markup'));
  for (const html of Object.values(pages)) {
    for (const [, code] of html.matchAll(/<script>([^]*?)<\/script>/g)) assert.doesNotThrow(() => new Function(code));
  }
  assert.throws(() => libraryUrl({ path: 'https://example.com', library_path: 'a', library_name: 'b.js' }), /Unexpected/);
});
