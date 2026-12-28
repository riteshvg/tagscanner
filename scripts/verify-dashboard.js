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

function backend(send, options = {}) {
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
      if (name === '@aws-sdk/client-sesv2') return {
        SESv2Client: class { send(command, config) {
          if (!options.sendEmail) throw new Error('Unexpected SES call');
          return options.sendEmail(command, config);
        } },
        SendEmailCommand: command('SendEmailCommand'),
      };
      if (name === './email-auth') return require(path.join(root, 'lambda/email-auth.js'));
      return require(name);
    },
    process: { env: { ADMIN_EMAIL: admin.email, BEDROCK_MODEL_ID: 'amazon.nova-lite-v1:0', ...options.env } },
    exports: {}, __dirname: path.join(root, 'lambda'), console: { log() {}, error() {} }, URL, Buffer, TextEncoder,
    setTimeout: callback => callback(), AbortSignal
  });
  vm.runInContext(lambda, context);
  return context;
}

function metrics() {
  const context = vm.createContext({ console });
  vm.runInContext(shared, context);
  return context.TagScannerDashboardData;
}

test('server Adobe Analytics requires explicit true consent and never includes raw questions', () => {
  const context = backend(async () => { throw new Error('Unexpected database call'); });
  const hits = [];
  context.fetch = async url => { hits.push(new URL(url)); };
  for (const consent of [undefined, null, false, 'true', 1]) {
    context.trackAA({ pageName: 'Test' }, consent);
  }
  assert.equal(hits.length, 0);
  context.trackAA({ pageName: 'Test', v8: 'private question' }, true);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].searchParams.has('v8'), false);
});

test('server visit recording requires explicit analytics consent', async () => {
  const writes = [];
  const context = backend(async command => { writes.push(plain(command.input)); return {}; });
  for (const consent of [undefined, false, 'true']) {
    const response = await context.exports.handler({ body: JSON.stringify({
      type: 'session_ping', clientId: 'device', analyticsConsent: consent
    }) });
    assert.equal(response.statusCode, 200);
    assert.equal(JSON.parse(response.body).recorded, false);
  }
  assert.equal(writes.length, 0);
  const response = await context.exports.handler({ body: JSON.stringify({
    type: 'session_ping', clientId: 'device', analyticsConsent: true, propertyName: 'Property'
  }) });
  assert.equal(response.statusCode, 200);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].Item.type, 'visit');
});

test('Google and email session issuance send analytics only with explicit consent', async () => {
  for (const provider of ['google', 'email']) {
    for (const consent of [false, true]) {
      const context = backend(async () => ({}));
      const hits = [];
      context.fetch = async url => {
        if (url.includes('omtrdc.net')) hits.push(new URL(url));
        return { ok: true, json: async () => ({ id: 'user', email: 'person@example.test', verified_email: true }) };
      };
      const response = provider === 'google'
        ? await context.handleAuth({ googleAccessToken: 'verified', analyticsConsent: consent }, null)
        : await context.createAuthenticatedSession({ id: 'user', email: 'person@example.test', analyticsConsent: consent });
      assert.equal(response.statusCode, 200);
      assert.equal(hits.length, consent ? 1 : 0);
    }
  }
});

test('Google sign-in preserves its verified identity and existing session issuance', async () => {
  const writes = [];
  const context = backend(async command => {
    assert.equal(command.kind, 'PutCommand');
    writes.push(plain(command.input));
    return {};
  });
  context.fetch = async () => ({
    ok: true, json: async () => ({ id: 'google-user', email: admin.email, name: 'Admin', verified_email: true }),
  });
  const response = await context.handleAuth({ googleAccessToken: 'test-token' }, null);
  const data = JSON.parse(response.body);
  assert.equal(response.statusCode, 200);
  assert.equal(data.userId, 'google-user');
  assert.equal(data.isAdmin, true);
  assert.equal(writes.length, 2);
  assert.equal(writes[1].TableName, 'tagscanner_sessions');
  assert.equal(writes[1].Item.sessionToken, data.sessionToken);
});

function welcomeBackend(options = {}) {
  const users = new Map();
  const sessions = [];
  const emails = [];
  let sessionUnavailable = false;
  function conditional() {
    const err = new Error('Condition failed');
    err.name = 'ConditionalCheckFailedException';
    throw err;
  }
  const context = backend(async command => {
    const input = command.input;
    if (input.TableName === 'tagscanner_sessions') {
      if (sessionUnavailable) throw new Error('Session database unavailable');
      assert.equal(command.kind, 'PutCommand');
      sessions.push(plain(input.Item));
      return {};
    }
    assert.equal(input.TableName, 'tagscanner_users');
    if (command.kind === 'PutCommand') {
      assert.equal(input.ConditionExpression, 'attribute_not_exists(userId)');
      if (users.has(input.Item.userId)) conditional();
      users.set(input.Item.userId, plain(input.Item));
      return {};
    }
    assert.equal(command.kind, 'UpdateCommand');
    const user = users.get(input.Key.userId);
    const values = input.ExpressionAttributeValues;
    if (input.ConditionExpression === '#welcome = :pending') {
      if (!user || user.welcomeEmailStatus !== 'pending') conditional();
      user.welcomeEmailStatus = 'sending';
    } else if (input.ConditionExpression === '#welcome = :sending') {
      if (!user || user.welcomeEmailStatus !== 'sending') conditional();
      user.welcomeEmailStatus = values[':status'];
    } else {
      assert.ok(user);
      Object.assign(user, { email: values[':email'], name: values[':name'], picture: values[':picture'], lastLoginAt: values[':login'] });
    }
    return {};
  }, {
    env: { EMAIL_AUTH_FROM: 'signin@example.test' },
    sendEmail: async (command, config) => {
      emails.push(plain(command.input));
      assert.ok(config.abortSignal);
      if (options.sendFailure) throw new Error('SES unavailable');
      return { MessageId: 'accepted-message' };
    }
  });
  return { context, users, sessions, emails, setSessionUnavailable(value) { sessionUnavailable = value; } };
}

for (const provider of ['Google', 'email']) {
  test(provider + ' account receives one welcome only after successful sign-in', async () => {
    const app = welcomeBackend();
    const identity = { id: provider + '-user', email: 'person@example.test', name: 'Person', verified_email: true };
    app.context.fetch = async () => ({ ok: true, json: async () => identity });
    const signIn = provider === 'Google'
      ? () => app.context.handleAuth({ googleAccessToken: 'verified-token' }, null)
      : () => app.context.createAuthenticatedSession(identity);
    const response = await signIn();
    assert.equal(response.statusCode, 200);
    assert.equal(JSON.parse(response.body).welcomeEmailStatus, 'accepted');
    assert.equal(app.sessions.length, 1);
    assert.equal(app.emails.length, 1);
    assert.equal(app.emails[0].FromEmailAddress, 'signin@example.test');
    assert.deepEqual(app.emails[0].Destination.ToAddresses, ['person@example.test']);
    const body = app.emails[0].Content.Simple.Body;
    for (const format of [body.Text.Data, body.Html.Data]) {
      assert.match(format, /account is ready/i);
      assert.match(format, /Excel/);
      assert.match(format, /Health Scans/);
      assert.match(format, /history/i);
      assert.match(format, /Thank you for downloading TagScanner!/);
      assert.match(format, /share it with colleagues/);
      assert.match(format, /honest rating or comment/);
      assert.match(format, /https:\/\/chromewebstore\.google\.com\/detail\/tagscanner\/mhejdbndckkddicchjjbaehfbmjjlmjn/);
      assert.match(format, /Ritesh Gupta/);
      assert.match(format, /Developer/);
      assert.match(format, /The Learning Project/);
      assert.match(format, /www\.thelearningproject\.in/);
      assert.doesNotMatch(format, /Your sign-in|30 days|Signing out/);
    }
    assert.doesNotMatch(body.Html.Data, /<(script|iframe)\b|<img\b[^>]*src=["']https?:/i);
    assert.match(body.Html.Data, /<img src="cid:tagscanner-icon" width="32" height="32" alt="TagScanner icon"/);
    assert.deepEqual([...new Set([...body.Html.Data.matchAll(/font-size:([^;"]+)/g)].map(match => match[1]))], ['16px']);
    assert.deepEqual([...new Set([...body.Html.Data.matchAll(/line-height:([^;"]+)/g)].map(match => match[1]))], ['1.6']);
    const attachments = app.emails[0].Content.Simple.Attachments;
    assert.equal(attachments.length, 1);
    assert.equal(attachments[0].ContentId, 'tagscanner-icon');
    assert.equal(attachments[0].ContentDisposition, 'INLINE');
    assert.equal(attachments[0].ContentType, 'image/png');
    assert.equal(attachments[0].ContentTransferEncoding, 'BASE64');
    assert.deepEqual(Buffer.from(attachments[0].RawContent.data), fs.readFileSync(path.join(root, 'images/tagscanner_32x32.png')));
    const createdAt = app.users.get(identity.id).createdAt;
    await signIn();
    assert.equal(app.emails.length, 1);
    assert.equal(app.sessions.length, 2);
    assert.equal(app.users.get(identity.id).createdAt, createdAt);
  });
}

test('concurrent first sign-ins claim only one welcome', async () => {
  const app = welcomeBackend();
  const identity = { id: 'new-user', email: 'person@example.test' };
  const responses = await Promise.all([
    app.context.createAuthenticatedSession(identity), app.context.createAuthenticatedSession(identity)
  ]);
  assert.ok(responses.every(response => response.statusCode === 200));
  assert.equal(app.emails.length, 1);
  assert.equal(app.users.get(identity.id).welcomeEmailStatus, 'accepted');
});

test('existing accounts are not re-created or sent new-account welcomes', async () => {
  const app = welcomeBackend();
  app.users.set('existing-user', { userId: 'existing-user', email: 'person@example.test', createdAt: '2025-01-01' });
  assert.equal((await app.context.createAuthenticatedSession({ id: 'existing-user', email: 'person@example.test', name: 'Updated' })).statusCode, 200);
  assert.equal(app.emails.length, 0);
  assert.equal(app.users.get('existing-user').createdAt, '2025-01-01');
  assert.equal(app.users.get('existing-user').name, 'Updated');
});

test('welcome failures are recorded without blocking sign-in or repeated sending', async () => {
  const app = welcomeBackend({ sendFailure: true });
  const identity = { id: 'new-user', email: 'person@example.test' };
  const response = await app.context.createAuthenticatedSession(identity);
  assert.equal(response.statusCode, 200);
  assert.equal(JSON.parse(response.body).welcomeEmailStatus, 'failed');
  assert.equal(app.users.get(identity.id).welcomeEmailStatus, 'failed');
  await app.context.createAuthenticatedSession(identity);
  assert.equal(app.emails.length, 1);
});

test('a welcome is not sent when session creation fails and remains pending for a successful sign-in', async () => {
  const app = welcomeBackend();
  const identity = { id: 'new-user', email: 'person@example.test' };
  app.setSessionUnavailable(true);
  assert.equal((await app.context.createAuthenticatedSession(identity)).statusCode, 500);
  assert.equal(app.emails.length, 0);
  assert.equal(app.users.get(identity.id).welcomeEmailStatus, 'pending');
  app.setSessionUnavailable(false);
  assert.equal((await app.context.createAuthenticatedSession(identity)).statusCode, 200);
  assert.equal(app.emails.length, 1);
});

test('account persistence failure cannot create a session or send a welcome', async () => {
  const context = backend(async () => { throw new Error('Account database unavailable'); });
  const response = await context.createAuthenticatedSession({ id: 'new-user', email: 'person@example.test' });
  assert.equal(response.statusCode, 500);
  assert.match(JSON.parse(response.body).error, /save your account/);
});

test('email authentication routes report missing sender setup without invoking AI', async () => {
  const context = backend(async () => { throw new Error('Unexpected database call'); });
  const response = await context.exports.handler({
    body: JSON.stringify({ type: 'emailAuthRequest', email: 'person@example.test' }),
    requestContext: { http: { method: 'POST', sourceIp: '192.0.2.1' } },
  });
  assert.equal(response.statusCode, 503);
  assert.match(JSON.parse(response.body).error, /Email sign-in is unavailable/);
});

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

test('users API preserves welcome-email states for the standalone dashboard', async () => {
  const records = ['accepted', 'failed', 'pending', 'sending', undefined].map((status, index) => ({
    userId: 'user-' + index, ...(status ? { welcomeEmailStatus: status } : {})
  }));
  const context = backend(async command => {
    if (command.kind === 'GetCommand') return { Item: admin };
    return { Items: command.input.TableName === 'tagscanner_users' ? records : [] };
  });
  const response = await context.handleUsers({ sessionToken: 'token' });
  assert.equal(response.statusCode, 200);
  const users = JSON.parse(response.body).users;
  for (const record of records) {
    assert.equal(users.find(user => user.userId === record.userId).welcomeEmailStatus, record.welcomeEmailStatus);
  }
});

test('standalone Users table shows true only for SES-accepted welcome emails', () => {
  const html = read('tagscanner-dashboard.html');
  const start = html.indexOf('function renderUsersTable(');
  const end = html.indexOf("document.getElementById('usersPrevBtn')", start);
  assert.ok(start >= 0 && end > start);
  const context = vm.createContext({
    esc: value => String(value), uInit: () => 'U', relTime: () => 'Today',
    fmtTok: () => '0', buildLimitCell: () => 'Default'
  });
  vm.runInContext(html.slice(start, end), context);
  const users = ['accepted', 'failed', 'pending', 'sending', undefined].map((status, index) => ({
    userId: 'user-' + index, welcomeEmailStatus: status
  }));
  users.push({ userId: 'anon#device', activityOnly: true });
  const wrap = { innerHTML: '', querySelectorAll: () => [] };
  context.renderUsersTable(users, wrap);
  assert.match(wrap.innerHTML, /Welcome email sent/);
  assert.match(wrap.innerHTML, /does not confirm inbox delivery/);
  const rows = Array.from(wrap.innerHTML.matchAll(/<tr data-uid="[^"]+"[^>]*>([\s\S]*?)<\/tr>/g), match => match[1]);
  assert.equal(rows.length, users.length);
  rows.forEach((row, index) => {
    const cells = Array.from(row.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g), match => match[1]);
    assert.equal(cells.length, 10);
    assert.equal(cells[2], index === 0 ? 'true' : 'false');
  });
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
