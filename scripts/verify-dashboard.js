#!/usr/bin/env node
// Run: node --test scripts/verify-dashboard.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const shared = read('vendor/dashboard-data.js');
const lambda = read('lambda/index.js');
const admin = { userId: 'admin', email: 'admin@example.test', name: 'Admin', expiresAt: 9999999999 };
const plain = value => JSON.parse(JSON.stringify(value));

function backend(send) {
  function command(kind) {
    return class { constructor(input) { this.kind = kind; this.input = input; } };
  }
  const commands = {};
  ['PutCommand', 'GetCommand', 'UpdateCommand', 'QueryCommand', 'ScanCommand', 'BatchWriteCommand']
    .forEach(kind => { commands[kind] = command(kind); });
  commands.DynamoDBDocumentClient = { from: () => ({ send }) };
  const context = vm.createContext({
    require: name => {
      if (name === '@aws-sdk/lib-dynamodb') return commands;
      if (name === '@aws-sdk/client-dynamodb') return { DynamoDBClient: class {} };
      if (name === '@aws-sdk/client-bedrock-runtime') return { BedrockRuntimeClient: class {}, InvokeModelCommand: command('InvokeModelCommand') };
      if (name === '@aws-sdk/client-sns') return { SNSClient: class {}, PublishCommand: command('PublishCommand') };
      return require(name);
    },
    process: { env: { ADMIN_EMAIL: admin.email, BEDROCK_MODEL_ID: 'amazon.nova-lite-v1:0' } },
    exports: {}, console: { log() {}, error() {} }, URL, Buffer, TextEncoder,
    setTimeout: callback => callback()
  });
  vm.runInContext(lambda, context);
  return context;
}

function metrics() {
  const context = vm.createContext({ console });
  vm.runInContext(shared, context);
  return context.TagScannerDashboardData;
}

test('admin activity scans all users, returns continuation and excludes bulky results', async () => {
  const context = backend(async command => {
    if (command.kind === 'GetCommand') return { Item: admin };
    assert.equal(command.kind, 'ScanCommand');
    assert.equal(command.input.TableName, 'tagscanner_queries');
    assert.equal(command.input.FilterExpression, undefined);
    assert.equal(command.input.Limit, 100);
    assert.deepEqual(plain(command.input.ExclusiveStartKey), { userId: 'previous', queryId: 'key' });
    assert.ok(!command.input.ProjectionExpression.includes('resultJson'));
    return { Items: [{ userId: 'someone-else', type: 'visit' }], LastEvaluatedKey: { userId: 'next' } };
  });
  const response = await context.handleAdminQueries({
    type: 'adminActivity', sessionToken: 'token', limit: 1000,
    lastKey: { userId: 'previous', queryId: 'key' }
  });
  const data = JSON.parse(response.body);
  assert.equal(data.items[0].userId, 'someone-else');
  assert.deepEqual(data.lastKey, { userId: 'next' });
  assert.equal(data.pricing.scanInput, 3 / 1e6);
  assert.equal(data.pricing.input, 0.06 / 1e6);
});

for (const type of ['adminActivity', 'adminQueries', 'getFeedback']) {
  for (const lastKey of [null, undefined, { userId: 'next', queryId: 'key' }]) {
    test(type + ' omits empty first-page keys and preserves continuation ' + JSON.stringify(lastKey), async () => {
      let scanned = false;
      const context = backend(async command => {
        if (command.kind === 'GetCommand') return { Item: admin };
        assert.equal(command.kind, 'ScanCommand');
        scanned = true;
        if (lastKey) {
          assert.deepEqual(plain(command.input.ExclusiveStartKey), lastKey);
        } else {
          assert.equal(Object.hasOwn(command.input, 'ExclusiveStartKey'), false);
        }
        return { Items: [] };
      });
      const request = { type, sessionToken: 'token', limit: 100, lastKey };
      const response = type === 'getFeedback'
        ? await context.handleGetFeedback(request)
        : await context.handleAdminQueries(request);
      assert.equal(response.statusCode, 200);
      assert.equal(scanned, true);
      assert.deepEqual(JSON.parse(response.body).items, []);
    });
  }
}

test('admin data remains admin-only', async () => {
  const context = backend(async command => {
    assert.equal(command.kind, 'GetCommand');
    return { Item: { ...admin, email: 'user@example.test' } };
  });
  assert.equal((await context.handleAdminQueries({ type: 'adminActivity', sessionToken: 'token' })).statusCode, 403);
});

test('filtered empty scan pages still load subsequent records and sort by date', async () => {
  const calls = [];
  const data = await metrics().loadPages(async request => {
    calls.push(plain(request));
    if (!request.lastKey) return { items: [], lastKey: { queryId: 'next' } };
    return { items: [{ createdAt: '2026-01-01' }, { createdAt: '2026-12-01' }], lastKey: null };
  }, { type: 'adminQueries', sessionToken: 'token' });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].lastKey, { queryId: 'next' });
  assert.equal(data.items[0].createdAt, '2026-12-01');
});

test('failed later pages reject instead of returning partial dashboard totals', async () => {
  await assert.rejects(metrics().loadPages(async request => {
    if (!request.lastKey) return { items: [{ type: 'scan' }], lastKey: { key: 1 } };
    throw new Error('second page failed');
  }, {}), /second page failed/);
});

test('metrics reconcile visits, chats, other types, costs and AI-only feedback denominator', () => {
  const data = metrics();
  const items = [
    { type: 'visit', userId: 'anon#one', email: admin.email, propertyKey: 'P#Production' },
    { type: 'chat', userId: 'user', feedback: 'positive', tokens: { input: 100, output: 20 }, costUsd: 0.03 },
    { type: 'scan', userId: 'user', tokens: { input: 1000, output: 100 } },
    { type: 'explain', userId: 'user', fromCache: true, tokens: { input: 0, output: 0 }, costUsd: 0 },
    { type: 'unknown', userId: 'user' }
  ];
  const stats = data.computeStats(items, { input: 0.06 / 1e6, output: 0.24 / 1e6, scanInput: 3 / 1e6, scanOutput: 15 / 1e6 });
  assert.equal(stats.total, 5);
  assert.equal(stats.totalAI, 3);
  assert.equal(stats.totalChats, 1);
  assert.equal(stats.totalVisits, 1);
  assert.equal(stats.totalOther, 1);
  assert.equal(stats.feedbackPct, 33);
  assert.equal(stats.cached, 1);
  assert.equal(stats.estimatedCosts, 1);
  assert.equal(stats.costScan, 0.0045000000000000005);
  assert.equal(stats.costChat, 0.03);
  assert.equal(data.breakdown(stats).counts.reduce((a, b) => a + b), stats.total);
  assert.equal(data.filterItems(items, true, admin.email).length, 4);
  assert.equal(data.typeLabel('visit'), 'Visit');
  assert.equal(data.typeLabel('unknown'), 'unknown');
});

test('period filter applies timestamps and excludes out-of-range records', () => {
  const items = [
    { createdAt: new Date().toISOString() },
    { submittedAt: new Date(Date.now() - 2 * 86400000).toISOString() },
    { createdAt: new Date(Date.now() - 40 * 86400000).toISOString() }
  ];
  assert.equal(metrics().filterItems(items, false, admin.email, 7).length, 2);
  assert.equal(metrics().filterItems(items, false, admin.email, 0).length, 3);
});

test('users aggregate subsequent scan pages and stitch every activity type consistently', async () => {
  const records = [
    { userId: 'user', email: 'user@example.test', type: 'chat', clientId: 'device', propertyKey: 'Property#Production', tokens: { input: 10 } },
    { userId: 'anon#device', type: 'visit', propertyKey: 'Property#Production' },
    { userId: 'anon#device', type: 'explain', tokens: { output: 5 } },
    { userId: 'missing-user', type: 'chat' }
  ];
  const context = backend(async command => {
    if (command.kind === 'GetCommand') return { Item: admin };
    const { TableName, ExclusiveStartKey } = command.input;
    if (TableName === 'tagscanner_users') {
      return ExclusiveStartKey
        ? { Items: [{ userId: 'user', email: 'user@example.test' }] }
        : { Items: [], LastEvaluatedKey: { userId: 'user' } };
    }
    return ExclusiveStartKey
      ? { Items: records.slice(1) }
      : { Items: records.slice(0, 1), LastEvaluatedKey: { userId: 'next' } };
  });
  const data = JSON.parse((await context.handleUsers({ sessionToken: 'token' })).body);
  const user = data.users.find(user => user.userId === 'user');
  assert.equal(user.stats.totalQueries, 3);
  assert.equal(user.stats.totalVisits, 1);
  assert.equal(user.stats.totalChats, 1);
  assert.equal(user.stats.totalExplains, 1);
  assert.equal(user.stats.totalInputTokens, 10);
  assert.equal(user.stats.totalOutputTokens, 5);
  assert.deepEqual(user.stats.linkedUserIds, ['anon#device']);
  assert.ok(data.users.some(user => user.userId === 'missing-user'));
  assert.equal(data.users.length, 2);
});

test('shared devices do not arbitrarily assign anonymous activity to an account', async () => {
  const context = backend(async command => {
    if (command.kind === 'GetCommand') return { Item: admin };
    if (command.input.TableName === 'tagscanner_users') return { Items: [{ userId: 'a' }, { userId: 'b' }] };
    return { Items: [
      { userId: 'a', clientId: 'shared', type: 'chat' },
      { userId: 'b', clientId: 'shared', type: 'chat' },
      { userId: 'anon#shared', type: 'visit' }
    ] };
  });
  const data = JSON.parse((await context.handleUsers({ sessionToken: 'token' })).body);
  assert.equal(data.users.length, 3);
});

test('config read failures are not reported as zero cost or default enabled settings', async () => {
  const context = backend(async command => {
    if (command.input.TableName === 'tagscanner_sessions') return { Item: admin };
    throw new Error('DynamoDB unavailable');
  });
  await assert.rejects(context.handleConfig({ sessionToken: 'token' }), /DynamoDB unavailable/);
  const response = await context.exports.handler({ body: JSON.stringify({ type: 'config', sessionToken: 'token' }) });
  assert.equal(response.statusCode, 500);
  assert.match(JSON.parse(response.body).error, /DynamoDB unavailable/);
});

test('maintenance retries unprocessed deletes and counts only confirmed deletions', async () => {
  let writes = 0;
  const context = backend(async command => {
    if (command.kind === 'ScanCommand') return { Items: [{ pk: 'one' }, { pk: 'two' }] };
    writes++;
    if (writes === 1) return { UnprocessedItems: { table: [command.input.RequestItems.table[1]] } };
    assert.equal(command.input.RequestItems.table.length, 1);
    return {};
  });
  assert.equal(await context.batchDeleteAll('table', 'pk'), 2);
  assert.equal(writes, 2);
});

test('maintenance reports exhaustion rather than claiming failed deletes succeeded', async () => {
  const context = backend(async command => {
    if (command.kind === 'ScanCommand') return { Items: [{ pk: 'one' }] };
    return { UnprocessedItems: command.input.RequestItems };
  });
  await assert.rejects(context.batchDeleteAll('table', 'pk'), /0 deletes confirmed/);
});

test('query logging persists per-model cost and cache metadata', async () => {
  let saved;
  const context = backend(async command => { saved = command.input.Item; return {}; });
  await context.logQuery('user', 'user@example.test', 'User', 'scan', 'Scan',
    { input: 1000, output: 100 }, {}, 'Property#Production', '', 'device', false);
  assert.equal(saved.modelId, 'global.anthropic.claude-sonnet-4-6');
  assert.equal(saved.costUsd, 0.0045000000000000005);
  assert.equal(saved.fromCache, false);
});

for (const type of ['scan', 'explain']) {
  test('cached ' + type + ' requests are recorded with zero cost and a history ID', async () => {
    const saved = [];
    const context = backend(async command => {
      if (command.kind === 'PutCommand') { saved.push(command.input.Item); return {}; }
      assert.equal(command.kind, 'GetCommand');
      if (command.input.TableName === 'tagscanner_sessions') return { Item: admin };
      return { Item: { report: { summary: 'Cached report' }, explanation: 'Cached explanation' } };
    });
    const result = await context.exports.handler({ body: JSON.stringify({
      type, sessionToken: 'token', fingerprint: 'fingerprint', code: 'return 1;',
      componentName: 'Custom code', propertyKey: 'P#Production',
      payload: { property: { name: 'P', environment: 'Production' } }
    }) });
    const body = JSON.parse(result.body);
    assert.equal(result.statusCode, 200);
    assert.equal(body.cached, true);
    assert.ok(body.queryId);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].type, type);
    assert.equal(saved[0].fromCache, true);
    assert.equal(saved[0].costUsd, 0);
    assert.deepEqual(plain(saved[0].tokens), { input: 0, output: 0 });
  });
}

test('maintenance requires explicit nonempty table selection', async () => {
  const context = backend(async command => {
    assert.equal(command.kind, 'GetCommand');
    return { Item: admin };
  });
  const result = await context.handlePurgeTestData({ sessionToken: 'token', tables: [] });
  assert.equal(result.statusCode, 400);
});

test('feedback exposes continuation keys instead of presenting one scan as complete', async () => {
  const context = backend(async command => {
    if (command.kind === 'GetCommand') return { Item: admin };
    assert.equal(command.input.Limit, 100);
    return { Items: [], LastEvaluatedKey: { feedbackId: 'next' } };
  });
  const data = JSON.parse((await context.handleGetFeedback({ sessionToken: 'token', limit: 100 })).body);
  assert.deepEqual(data.lastKey, { feedbackId: 'next' });
});

test('legacy standalone adminQueries requests keep their complete all-type response during rollout', async () => {
  const context = backend(async command => {
    if (command.kind === 'GetCommand') return { Item: admin };
    assert.equal(command.input.Limit, undefined);
    assert.equal(command.input.FilterExpression, undefined);
    return command.input.ExclusiveStartKey
      ? { Items: [{ type: 'chat' }] }
      : { Items: [{ type: 'visit' }], LastEvaluatedKey: { queryId: 'next' } };
  });
  const data = JSON.parse((await context.handleAdminQueries({ type: 'adminQueries', sessionToken: 'token' })).body);
  assert.equal(data.items.length, 2);
  assert.equal(data.lastKey, null);
});

test('scan invocations preserve the deployed Bedrock model override', async () => {
  let invoked;
  const context = backend(async () => ({}));
  vm.runInContext('bedrockClient.send = async command => { globalThis.invoked = command.input; return { body: Buffer.from(JSON.stringify({content:[{text:"ok"}],usage:{input_tokens:1,output_tokens:1}})) }; };', context);
  await context.invokeClaude('system', 'message', 10, 'global.anthropic.claude-sonnet-4-6');
  invoked = context.invoked;
  assert.equal(invoked.modelId, 'global.anthropic.claude-sonnet-4-6');
  assert.equal(context.friendlyModelName('global.anthropic.claude-3-5-haiku-20241022-v1:0'), 'Claude 3.5 Haiku');
});

for (const entry of ['tagscanner-dashboard.html', 'vendor/dashboard.html']) {
  test(entry + ' reconciles app-wide pages and updates the exclude-admin filter', async () => {
    const html = read(entry);
    const nodes = new Map();
    const ids = new Set(Array.from(html.matchAll(/\bid="([^"]+)"/g), match => match[1]));
    function node(id) {
      assert.ok(ids.has(id), 'Missing dashboard element ' + id);
      if (!nodes.has(id)) nodes.set(id, {
        style: {}, textContent: '', innerHTML: '', checked: false, value: id === 'usagePeriod' ? '0' : '',
        classList: { toggle() {}, add() {}, remove() {} },
        listeners: {}, addEventListener(name, callback) { this.listeners[name] = callback; },
        getContext() { return {}; }, querySelectorAll() { return []; }
      });
      return nodes.get(id);
    }
    const calls = [];
    const context = vm.createContext({
      document: { getElementById: node, querySelectorAll: () => [] },
      localStorage: { getItem: () => null },
      Chart: class { destroy() {} resize() {} },
      fetch: async (url, options) => {
        const body = JSON.parse(options.body);
        calls.push(body);
        let data;
        if (body.type === 'adminActivity') {
          data = body.lastKey
            ? { items: [{ userId: 'user', email: 'user@example.test', type: 'chat', createdAt: new Date().toISOString(), costUsd: 0 }], lastKey: null, adminEmail: admin.email }
            : { items: [{ userId: 'admin', email: admin.email, type: 'visit', createdAt: new Date().toISOString() }], lastKey: { queryId: 'next' }, adminEmail: admin.email };
        } else if (body.type === 'users') data = { users: [] };
        else if (body.type === 'config') data = { ai_enabled: true, today_cost_usd: 0, cost_limit_usd: 5 };
        else data = { items: [] };
        return { ok: true, json: async () => data };
      },
      console, window: { TagScannerAuth: { getSession: () => ({ ...admin, sessionToken: 'token' }) } }
    });
    vm.runInContext(shared, context);
    if (entry === 'tagscanner-dashboard.html') {
      const scripts = Array.from(html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g), match => match[1]);
      scripts.filter(Boolean).forEach(script => new vm.Script(script));
      vm.runInContext(scripts.find(script => script.includes('var COMPANY_KEY')), context);
    } else vm.runInContext(read('vendor/dashboard.js'), context);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(node('statTotal').textContent, 2);
    assert.match(node('usageReconciliation').textContent, /2 records = 1 visits/);
    assert.equal(calls.filter(call => call.type === 'adminActivity').length, 2);
    assert.ok(!calls.some(call => call.type === 'history'));
    node('excludeAdmin').checked = true;
    node('excludeAdmin').listeners.change();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(node('statTotal').textContent, 1);
    assert.match(node('usageReconciliation').textContent, /1 chats/);
  });
}
