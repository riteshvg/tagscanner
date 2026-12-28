#!/usr/bin/env node
'use strict';

// Creates or updates the "TagScanner QA" Adobe Tags property and builds it to Development.
// Prints the plan and contacts nothing unless --apply is given. It never submits, approves or publishes a library.

const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const definition = require('../qa/property-definition.js');

const REACTOR = 'https://reactor.adobe.io';
const IMS_TOKEN_URL = 'https://ims-na1.adobelogin.com/ims/token/v3';
const DEFAULT_SCOPES = 'openid,AdobeID,read_organizations,additional_info.projectedProductContext,session';
const LIBRARY_NAME = 'TagScanner QA';
const NEEDED_RIGHTS = ['develop', 'manage_extensions', 'manage_environments'];
const OUTPUT = path.join(__dirname, '..', 'qa', 'generated');

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const descriptor = item => `${item.extension}::${item.type}::${item.name}`;
const link = (type, id) => ({ data: { id, type } });

function readCredentials(env) {
  const names = ['ADOBE_CLIENT_ID', 'ADOBE_CLIENT_SECRET', 'ADOBE_ORG_ID'];
  const missing = names.filter(name => !env[name]);
  if (missing.length) throw new Error(`Set these environment variables first: ${missing.join(', ')}`);
  return {
    clientId: env.ADOBE_CLIENT_ID, clientSecret: env.ADOBE_CLIENT_SECRET, orgId: env.ADOBE_ORG_ID,
    scopes: env.ADOBE_SCOPES || DEFAULT_SCOPES, companyId: env.ADOBE_COMPANY_ID
  };
}

function createClient(credentials, { fetch, sleep }) {
  let token;

  async function signIn() {
    const response = await fetch(IMS_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials', client_id: credentials.clientId,
        client_secret: credentials.clientSecret, scope: credentials.scopes
      })
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || !body.access_token) {
      throw new Error(`Adobe sign-in failed (HTTP ${response.status}): ${body.error || 'no token returned'}` +
        (/scope/.test(body.error || '') ? '. Set ADOBE_SCOPES to the scopes shown in Developer Console.' : ''));
    }
    token = body.access_token;
  }

  async function request(method, route, data) {
    for (let attempt = 1; ; attempt++) {
      const response = await fetch(REACTOR + route, {
        method,
        headers: {
          Authorization: `Bearer ${token}`, 'x-api-key': credentials.clientId, 'x-gw-ims-org-id': credentials.orgId,
          Accept: 'application/vnd.api+json;revision=1', 'Content-Type': 'application/vnd.api+json'
        },
        body: data === undefined ? undefined : JSON.stringify({ data })
      });
      if (response.status === 429 && attempt < 5) { await sleep(2000 * attempt); continue; }
      const text = await response.text();
      if (!response.ok) {
        let detail = text.slice(0, 500);
        try { detail = JSON.parse(text).errors.map(error => error.detail || error.title).join('; '); } catch (e) {}
        const hint = response.status === 403 ? ' (check the API and product profile rights on this credential)' : '';
        throw Object.assign(new Error(`${method} ${route.split('?')[0]} failed with HTTP ${response.status}${hint}: ${detail}`),
          { status: response.status });
      }
      return text ? JSON.parse(text) : {};
    }
  }

  async function list(route) {
    const items = [];
    for (let page = 1; page;) {
      const body = await request('GET', `${route}${route.includes('?') ? '&' : '?'}page[size]=100&page[number]=${page}`);
      items.push(...body.data);
      page = body.meta?.pagination?.next_page;
    }
    return items;
  }

  return { signIn, request, list };
}

const itemsOf = extension => [...definition.dataElements, ...definition.rules.flatMap(rule => rule.components)]
  .filter(item => item.extension === extension);

function findPackages(available) {
  const packages = {};
  const unavailable = {};
  for (const { name, optional } of definition.extensions) {
    const candidates = available.filter(item => item.attributes.name === name && item.attributes.platform === 'web');
    packages[name] = candidates.find(item => item.attributes.availability === 'public') || candidates[0];
    let problem = !packages[name] && `The ${name} extension is not available to this company.`;
    for (const item of packages[name] ? itemsOf(name) : []) {
      const offered = packages[name].attributes[item.type === 'dataElements' ? 'data_elements' : item.type];
      if (Array.isArray(offered) && !offered.some(entry => entry.id === descriptor(item) || entry.name === item.name)) {
        problem = `${descriptor(item)} is not offered by the available extension version.`;
      }
    }
    if (problem && !optional) throw new Error(`${problem} Nothing was changed.`);
    if (problem) unavailable[name] = problem;
  }
  return { packages, unavailable };
}

async function apply(credentials, { fetch, sleep = wait, log = console.log }) {
  const api = createClient(credentials, { fetch, sleep });
  const { PROPERTY_NAME, MARKER_DATA_ELEMENT } = definition;
  const heads = items => items.filter(item => !item.attributes.revision_number);
  const byName = (items, name) => items.find(item => item.attributes.name === name);

  async function create(route, type, attributes, relationships) {
    const { data } = await api.request('POST', route, { type, attributes, ...(relationships && { relationships }) });
    log(`created ${type}: ${attributes.name || attributes.delegate_descriptor_id || data.id}`);
    return data;
  }

  // Compares only the attributes we define; Reactor returns settings as a JSON string.
  async function sync(existing, route, type, attributes, relationships) {
    if (!existing) return create(route, type, attributes, relationships);
    const parse = value => { try { return JSON.parse(value || '{}'); } catch (e) { return value; } };
    const same = Object.entries(attributes).every(([key, value]) => key === 'settings'
      ? isDeepStrictEqual(parse(existing.attributes.settings), parse(value))
      : existing.attributes[key] === value);
    if (same) return existing;
    const { data } = await api.request('PATCH', `/${type}/${existing.id}`, { id: existing.id, type, attributes });
    log(`updated ${type}: ${attributes.name || attributes.delegate_descriptor_id}`);
    return data;
  }

  await api.signIn();
  const companies = await api.list('/companies');
  const company = credentials.companyId
    ? companies.find(item => item.id === credentials.companyId)
    : companies.length === 1 && companies[0];
  if (!company) {
    throw new Error('Set ADOBE_COMPANY_ID to one of: ' +
      (companies.map(item => `${item.id} (${item.attributes.name})`).join(', ') || 'none; this credential sees no companies'));
  }

  const { packages, unavailable } = findPackages(await api.list('/extension_packages?filter[platform]=EQ web'));

  const matches = (await api.list(`/companies/${company.id}/properties`)).filter(item => item.attributes.name === PROPERTY_NAME);
  if (matches.length > 1) throw new Error(`More than one property is named "${PROPERTY_NAME}". Nothing was changed.`);
  let property = matches[0];
  if (property) {
    const [elements, rules] = await Promise.all(['data_elements', 'rules'].map(type => api.list(`/properties/${property.id}/${type}`)));
    if ((elements.length || rules.length) && !byName(elements, MARKER_DATA_ELEMENT)) {
      throw new Error(`"${PROPERTY_NAME}" (${property.id}) was not created by this script. Nothing was changed.`);
    }
  } else {
    property = await create(`/companies/${company.id}/properties`, 'properties',
      { name: PROPERTY_NAME, platform: 'web', domains: ['thelearningproject.in'] });
    property = (await api.request('GET', `/properties/${property.id}`)).data;
  }
  const rights = property.meta?.rights;
  const missingRights = rights ? NEEDED_RIGHTS.filter(right => !rights.includes(right)) : [];
  if (missingRights.length) throw new Error(`This credential needs these rights on "${PROPERTY_NAME}": ${missingRights.join(', ')}`);
  const base = `/properties/${property.id}`;

  const installed = heads(await api.list(`${base}/extensions`));
  const extensions = {};
  for (const wanted of definition.extensions) {
    if (unavailable[wanted.name]) continue;
    const attributes = wanted.settings
      ? { delegate_descriptor_id: `${wanted.name}::extensionConfiguration::config`, settings: JSON.stringify(wanted.settings) }
      : {};
    try {
      extensions[wanted.name] = await sync(byName(installed, wanted.name), `${base}/extensions`, 'extensions',
        attributes, { extension_package: link('extension_packages', packages[wanted.name].id) });
    } catch (error) {
      if (!wanted.optional || !(error.status >= 400 && error.status < 500)) throw error;
      unavailable[wanted.name] = error.message;
    }
  }
  const usable = item => !unavailable[item.extension];
  const wantedElements = definition.dataElements.filter(usable);
  const wantedRules = definition.rules.filter(rule => rule.components.every(usable));
  for (const [name, problem] of Object.entries(unavailable)) {
    log(`WARNING: skipped ${name} and what needs it: ${problem}`);
    [...definition.dataElements.filter(item => item.extension === name).map(item => item.label),
      ...definition.rules.filter(rule => rule.components.some(item => item.extension === name)).map(rule => rule.name)]
      .forEach(label => log(`  skipped: ${label}`));
  }
  const providedBy = item => ({ extension: link('extensions', extensions[item.extension].id) });

  const existingElements = heads(await api.list(`${base}/data_elements`));
  const elements = [];
  for (const item of wantedElements) {
    elements.push(await sync(byName(existingElements, item.label), `${base}/data_elements`, 'data_elements', {
      name: item.label, delegate_descriptor_id: descriptor(item), settings: JSON.stringify(item.settings), enabled: true, ...item.attributes
    }, providedBy(item)));
  }

  // Web SDK's Update Variable action stores the variable's Adobe ID, which exists only once it is created.
  const settingsOf = component => JSON.stringify(component.dataElementLabel
    ? { ...component.settings, dataElementId: byName(elements, component.dataElementLabel).id }
    : component.settings);

  const existingRules = heads(await api.list(`${base}/rules`));
  const rules = [];
  for (const item of wantedRules) {
    const enabled = item.enabled !== false;
    const existing = byName(existingRules, item.name);
    const rule = await sync(existing, `${base}/rules`, 'rules', { name: item.name, enabled });
    rules.push(rule);
    const existingComponents = existing ? await api.list(`/rules/${rule.id}/rule_components`) : [];
    for (const [index, component] of item.components.entries()) {
      const name = `${index + 1} ${component.name}`;
      await sync(byName(existingComponents, name), `${base}/rule_components`, 'rule_components', {
        name, order: index, delegate_descriptor_id: descriptor(component), settings: settingsOf(component), ...component.attributes
      }, { ...providedBy(component), rules: { data: [{ id: rule.id, type: 'rules' }] } });
    }
    const wantedNames = item.components.map((component, index) => `${index + 1} ${component.name}`);
    for (const stale of existingComponents.filter(component => !wantedNames.includes(component.attributes.name))) {
      await api.request('DELETE', `/rule_components/${stale.id}`);
      log(`removed outdated rule component: ${stale.attributes.name} from ${item.name}`);
    }
  }

  const hosts = await api.list(`${base}/hosts`);
  const host = hosts.find(item => item.attributes.type_of === 'akamai') ||
    await create(`${base}/hosts`, 'hosts', { name: 'Adobe Managed', type_of: 'akamai' });
  const environments = await api.list(`${base}/environments`);
  let environment = environments.find(item => item.attributes.stage === 'development') ||
    await create(`${base}/environments`, 'environments', { name: 'Development', stage: 'development' }, { host: link('hosts', host.id) });

  const libraries = await api.list(`${base}/libraries`);
  let library = libraries.find(item => item.attributes.name === LIBRARY_NAME && item.attributes.state === 'development') ||
    await create(`${base}/libraries`, 'libraries', { name: LIBRARY_NAME });
  if (library.relationships?.environment?.data?.id !== environment.id) {
    await api.request('POST', `/libraries/${library.id}/relationships/environment`, { id: environment.id, type: 'environments' });
  }

  // Libraries hold revisions, not the editable head versions.
  for (const [type, items] of Object.entries({ extensions: Object.values(extensions), data_elements: elements, rules })) {
    const revisions = [];
    for (const item of items) {
      const { data } = await api.request('PATCH', `/${type}/${item.id}`, { id: item.id, type, attributes: {}, meta: { action: 'revise' } });
      revisions.push({ id: data.id, type });
    }
    await api.request('PATCH', `/libraries/${library.id}/relationships/${type}`, revisions);
  }
  let build = (await api.request('POST', `/libraries/${library.id}/builds`)).data;
  log('building to Development...');
  for (let attempt = 0; build.attributes.status === 'pending' && attempt < 60; attempt++) {
    await sleep(5000);
    build = (await api.request('GET', `/builds/${build.id}`)).data;
  }
  if (build.attributes.status !== 'succeeded') throw new Error(`Build ${build.id} ended as "${build.attributes.status}"`);
  log('build succeeded');

  environment = (await api.request('GET', `/environments/${environment.id}`)).data;
  const url = libraryUrl(environment.attributes);
  const reachable = await fetch(url, { method: 'HEAD' }).then(response => response.ok, () => false);
  if (!reachable) {
    log(`WARNING: ${url} did not load. Compare it with the embed code under Environments in Adobe Tags; new builds can take a few minutes.`);
  }
  return { companyName: company.attributes.name, propertyId: property.id, libraryUrl: url };
}

function libraryUrl({ path: root, library_path: folder, library_name: file }) {
  const url = new URL([/^https?:/.test(root) ? root : `https://${root}`, folder, file].map(part => part.replace(/^\/+|\/+$/g, '')).join('/'));
  if (url.protocol !== 'https:' || url.hostname !== 'assets.adobedtm.com') throw new Error(`Unexpected library address: ${url}`);
  return url.href;
}

function testPages(url) {
  // The policy blocks analytics requests, so the dummy report suite and datastream never receive a hit.
  const escape = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  const buttons = definition.rules
    .filter(rule => rule.enabled !== false && rule.components[0].name === 'direct-call')
    .map(rule => `<button data-track="${escape(rule.components[0].settings.identifier)}">${escape(rule.name.slice(0, 60))}</button>`);
  const steps = definition.checklist.map(([area, expected]) => `<li><b>${escape(area)}</b>: ${escape(expected)}</li>`);
  const page = (title, note, script) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="img-src 'self' data:; connect-src 'self'; frame-src 'none'">
<title>${title}</title>
<style>body { font: 14px sans-serif; margin: 24px; } button { margin: 3px; } li { margin: 6px 0; } #qa-tall { height: 900px; }</style>
<script>
window.qaData = { page: { name: 'QA home' }, status: 'ready' };
window.digitalData = { page: { info: { name: 'QA home' } } };
window.adobeDataLayer = Object.assign([], { page: { title: 'QA title' } });
window.dataLayer = Object.assign([], { page: { type: 'QA type' } });
document.cookie = 'qaCookie=qa-cookie-value; SameSite=Lax';
localStorage.setItem('qaLocal', 'qa-local-value');
sessionStorage.setItem('qaSession', 'qa-session-value');
</script>
${script}
</head>
<body>
<h1>${title}</h1>
<p>${note}</p>
<p><a href="index.html">Tags on load</a> | <a href="index.html?campaign=qa">With campaign</a> | <a href="late.html">Late Tags</a> | <a href="no-tags.html">No Tags</a></p>
<h2>What to check in TagScanner</h2>
<ol>
${steps.join('\n')}
</ol>
<h2>Trigger rules</h2>
<p><button id="qa-click">QA 11 Click</button>
<button id="qa-status">QA 06 Data element change</button>
<button id="qa-history">QA 13 History change</button>
<button id="qa-custom">QA 13 Custom event</button></p>
<form id="qa-form"><button>QA 12 Form submit</button></form>
<p>${buttons.join('\n')}</p>
<p>Last triggered: <output id="qa-last">nothing yet</output></p>
<div id="qa-tall"></div>
<p>End of page (QA 13 page bottom)</p>
<script>
function triggered(text) { document.getElementById('qa-last').textContent = text; }
document.getElementById('qa-form').addEventListener('submit', function (event) { event.preventDefault(); triggered('QA 12 Form submit'); });
document.addEventListener('click', function (event) {
  var button = event.target.closest('button');
  if (!button || button.form) return;
  if (button.id === 'qa-status') window.qaData.status = 'changed ' + Date.now();
  if (button.id === 'qa-history') history.pushState({}, '', '#' + Date.now());
  if (button.id === 'qa-custom') button.dispatchEvent(new CustomEvent('qa-custom-event', { bubbles: true }));
  if (button.dataset.track) {
    if (!window._satellite) { triggered('Tags is not loaded'); return; }
    window._satellite.track(button.dataset.track);
  }
  triggered(button.textContent);
});
</script>
</body>
</html>
`;
  return {
    'index.html': page('TagScanner QA', 'Adobe Tags loads with the page.', `<script src="${url}" async></script>`),
    'late.html': page('TagScanner QA: late Tags', 'Adobe Tags loads after 3 seconds.', `<script>
setTimeout(function () {
  var script = document.createElement('script');
  script.src = ${JSON.stringify(url)};
  document.head.appendChild(script);
}, 3000);
</script>`),
    'no-tags.html': page('TagScanner QA: no Tags', 'This page has no Adobe Tags library.', '')
  };
}

function describe(log = console.log) {
  log(`Property: ${definition.PROPERTY_NAME}\nExtensions: ${definition.extensions.map(item => item.name).join(', ')}`);
  log('\nData elements');
  definition.dataElements.forEach(item => log(`  ${item.label}: ${item.checks}`));
  log('\nRules');
  definition.rules.forEach(item => log(`  ${item.name}: ${item.checks}`));
  log('\nWhat to check in TagScanner (also shown on the test pages)');
  definition.checklist.forEach(([area, expected]) => log(`  ${area}: ${expected}`));
}

async function main() {
  const args = process.argv.slice(2);
  const unknown = args.filter(arg => arg !== '--apply');
  if (unknown.length) throw new Error(`Unknown option: ${unknown.join(' ')}. The only option is --apply.`);
  if (!args.length) {
    describe();
    console.log('\nPlan only: Adobe was not contacted. Run again with --apply to create or update the property.');
    return;
  }
  const result = await apply(readCredentials(process.env), { fetch });
  fs.mkdirSync(OUTPUT, { recursive: true });
  for (const [name, html] of Object.entries(testPages(result.libraryUrl))) fs.writeFileSync(path.join(OUTPUT, name), html);
  console.log(`\nCompany: ${result.companyName}\nProperty: ${result.propertyId}\nDevelopment library: ${result.libraryUrl}`);
  console.log('Test pages: qa/generated. Serve them with: python3 -m http.server 8123 --bind 127.0.0.1 --directory qa/generated');
}

module.exports = { apply, libraryUrl, readCredentials, testPages };

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
