#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

const root = path.join(__dirname, '..');
const read = name => fs.readFileSync(path.join(root, name), 'utf8');
const popup = read('popup.js');
const helpers = popup.slice(popup.indexOf('async function readTabSnapshot('), popup.indexOf('// Allow the Env Override'));
assert.ok(helpers.includes('function reloadScanTab('));

function clock() {
  let time = 0, nextId = 0;
  const tasks = new Map();
  return {
    tasks,
    now: () => time,
    setTimeout(callback, delay = 0) {
      const id = ++nextId;
      tasks.set(id, { at: time + delay, callback });
      return id;
    },
    clearTimeout: id => tasks.delete(id),
    advance(milliseconds) {
      const end = time + milliseconds;
      while (true) {
        const next = [...tasks.entries()].filter(([, task]) => task.at <= end)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        tasks.delete(next[0]);
        time = next[1].at;
        next[1].callback();
      }
      time = end;
    }
  };
}

async function flush() { await new Promise(resolve => setImmediate(resolve)); }
function container(name = 'Test Property') {
  return {
    property: { name, id: 'property-id' }, rules: [], extensions: {},
    dataElements: { Code: { settings: { source: function () { return 'complete source'; } } } },
    environment: { stage: 'production' }
  };
}

function browser(options = {}) {
  const timer = clock();
  const listeners = [];
  const pageEvents = new Map();
  const updates = new Set();
  const injections = [];
  const reloads = [];
  const nodes = new Map();
  const scripts = [];
  let popupReloads = 0;
  const globals = {
    console: { log() {}, warn() {}, error() {} },
    Date: class extends Date { static now() { return timer.now(); } },
    setTimeout: timer.setTimeout, clearTimeout: timer.clearTimeout
  };
  const chrome = {
    runtime: { id: 'test-extension', onMessage: { addListener: fn => listeners.push(fn) },
      sendMessage: () => { throw new Error('Snapshots must use the original response channel'); } },
    storage: { local: { set() {}, get: async () => ({ launch_tab_id: 7 }) } },
    scripting: { executeScript: async request => {
      assert.equal(request.target.tabId, 7);
      if (options.denied) throw new Error('Cannot access contents of the page. Extension manifest must request permission.');
      injections.push(request);
      const context = request.world === 'MAIN' ? main : isolated;
      vm.runInContext(read(request.files[0]), context);
    } },
    tabs: {
      sendMessage: (id, request) => {
        assert.equal(id, 7);
        return new Promise(resolve => { for (const listener of listeners) listener(request, {}, resolve); });
      },
      onUpdated: { addListener: fn => updates.add(fn), removeListener: fn => updates.delete(fn) },
      reload: (id, callback) => { reloads.push(id); callback(); }
    }
  };
  const isolated = vm.createContext({
    ...globals, chrome,
    addEventListener: (name, handler) => pageEvents.set(name, handler),
    document: {
      readyState: 'complete', querySelectorAll: selector => selector === 'script' ? scripts : [],
      querySelector: () => null, getElementById: () => null,
      createElement: () => { throw new Error('DOM script injection is blocked by site CSP'); }
    }
  });
  isolated.window = isolated;
  const main = vm.createContext({
    ...globals,
    postMessage: data => timer.setTimeout(() => {
      const handler = pageEvents.get('message');
      if (handler) handler({ source: vm.runInContext('window', isolated), data });
    }, 0)
  });
  main.window = main;
  const context = vm.createContext({
    ...globals, chrome,
    location: { reload: () => { popupReloads++; } },
    document: { getElementById: id => nodes.get(id) || null }
  });
  context.window = context;
  vm.runInContext(helpers, context);
  return { context, main, isolated, timer, chrome, scripts, injections, reloads, updates, nodes, listeners,
    get popupReloads() { return popupReloads; } };
}

test('a previously loaded tab is detected without automatic content scripts or DOM script injection', async () => {
  const app = browser();
  app.main._satellite = { _container: container() };
  app.scripts.push({ src: 'https://assets.adobedtm.com/property/launch.min.js' });
  const result = app.context.readTabSnapshot(7);
  await flush();
  app.timer.advance(250);
  const snapshot = await result;
  assert.equal(snapshot.satellite.property.name, 'Test Property');
  assert.equal(snapshot.scriptURL, app.scripts[0].src);
  assert.match(snapshot.satellite.dataElements.Code.settings.source, /return 'complete source'/);
  assert.equal(snapshot.satellite._rawDECount, 1);
  assert.equal(app.injections[0].files[0], 'content_scripts.js');
  assert.equal(app.injections[1].world, 'MAIN');
  assert.equal(app.injections[1].files[0], 'pass_satellite.js');
  assert.equal(JSON.parse(read('manifest.json')).content_scripts, undefined);
});

test('a dynamically loaded Adobe library returns through the original channel, not a pending result', async () => {
  const app = browser();
  const result = app.context.readTabSnapshot(7);
  await flush();
  let completed = false;
  result.then(() => { completed = true; });
  app.timer.advance(5000);
  await flush();
  assert.equal(completed, false);
  app.main._satellite = { _container: container('Delayed Property') };
  app.scripts.push({ src: 'https://assets.adobedtm.com/dynamic/launch.min.js' });
  app.timer.advance(500);
  assert.equal((await result).satellite.property.name, 'Delayed Property');
});

test('reopening on the same tab refreshes the snapshot without duplicate content listeners', async () => {
  const app = browser();
  app.main._satellite = { _container: container('First') };
  let result = app.context.readTabSnapshot(7);
  await flush();
  app.timer.advance(250);
  assert.equal((await result).satellite.property.name, 'First');
  const listenerCount = app.listeners.length;
  app.main._satellite = undefined;
  app.scripts.length = 0;
  result = app.context.readTabSnapshot(7);
  await flush();
  app.timer.advance(1000);
  app.main._satellite = { _container: container('Updated') };
  app.scripts.push({ src: 'https://assets.adobedtm.com/updated/launch.min.js' });
  app.timer.advance(500);
  const updated = await result;
  assert.equal(updated.satellite.property.name, 'Updated');
  assert.equal(updated.scriptURL, app.scripts[0].src);
  assert.equal(app.isolated.__tagScannerContentScriptLoaded, true);
  assert.equal(app.listeners.length, listenerCount);
});

test('a page without Adobe Tags times out explicitly instead of returning a fake snapshot', async () => {
  const app = browser();
  const rejected = assert.rejects(app.context.readTabSnapshot(7), /after waiting 12 seconds/);
  await flush();
  app.timer.advance(12000);
  await rejected;
  assert.equal(app.timer.tasks.size, 0);
});

test('serialization and tab permission failures remain explicit', async () => {
  const app = browser();
  const cyclic = container();
  cyclic.self = cyclic;
  app.main._satellite = { _container: cyclic };
  const rejected = assert.rejects(app.context.readTabSnapshot(7), /Could not serialize/);
  await flush();
  app.timer.advance(250);
  await rejected;
  await assert.rejects(browser({ denied: true }).context.readTabSnapshot(7), /Cannot access contents/);
});

test('Refresh Tab Now waits for the target website to load before reloading the application', async () => {
  const app = browser();
  for (const id of ['refresh-modal', 'refresh-tab-btn', 'refresh-modal-close', 'refresh-status']) {
    app.nodes.set(id, { style: {}, events: {}, addEventListener(name, handler) { this.events[name] = handler; } });
  }
  vm.runInContext(popup.slice(popup.indexOf('function showRefreshModal('), popup.indexOf('//TODO:')), app.context);
  app.context.showRefreshModal(null);
  const button = app.nodes.get('refresh-tab-btn');
  const clicked = button.events.click.call(button);
  await flush();
  assert.deepEqual(app.reloads, [7]);
  assert.equal(app.popupReloads, 0);
  app.timer.advance(8000);
  assert.equal(app.popupReloads, 0, 'the old fixed eight-second countdown must not race website loading');
  for (const handler of app.updates) handler(8, { status: 'complete' });
  assert.equal(app.popupReloads, 0);
  for (const handler of app.updates) handler(7, { status: 'complete' });
  await clicked;
  assert.equal(app.popupReloads, 1);
  assert.equal(app.updates.size, 0);
  assert.equal(app.timer.tasks.size, 0);
});

test('reload timeout and browser errors reject and clean up the completion listener', async () => {
  const app = browser();
  const rejected = assert.rejects(app.context.reloadScanTab(7), /30 seconds/);
  app.timer.advance(30000);
  await rejected;
  assert.equal(app.updates.size, 0);
  app.chrome.runtime.lastError = { message: 'No tab with id: 7' };
  await assert.rejects(app.context.reloadScanTab(7), /No tab with id/);
  assert.equal(app.updates.size, 0);
  assert.equal(app.timer.tasks.size, 0);
});
