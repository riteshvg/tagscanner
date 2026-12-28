#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const createEmailAuth = require('../lambda/email-auth');
const root = path.join(__dirname, '..');
const ip = '192.0.2.1';

function backend(overrides = {}) {
  let time = 1800000000000;
  const records = new Map();
  const emails = [];
  const sessions = [];
  function conditional() {
    const error = new Error('Condition failed');
    error.name = 'ConditionalCheckFailedException';
    throw error;
  }
  const ddb = { async send(command) {
    const input = command.input;
    if (/(^|[^#\w])consumed\b/i.test((input.UpdateExpression || '') + ' ' + (input.ConditionExpression || ''))) {
      const error = new Error('Attribute name is a reserved keyword: consumed');
      error.name = 'ValidationException';
      throw error;
    }
    const values = input.ExpressionAttributeValues || {};
    const key = (input.Item || input.Key).pk;
    const item = records.get(key);
    if (input.Item) {
      if (key.includes('#cooldown#') && item && item.nextSendAt > values[':now']) conditional();
      if (key.includes('#code#') && item) conditional();
      records.set(key, { ...input.Item });
    } else if (key.includes('#rate#')) {
      const next = { count: (item ? item.count : 0) + 1, ttl: values[':ttl'] };
      records.set(key, next);
      return { Attributes: { ...next } };
    } else if (input.UpdateExpression.includes('delivered')) {
      if (!item) conditional();
      item.delivered = true;
    } else if (input.UpdateExpression.includes('attempts')) {
      if (!item || item.ttl <= values[':now'] || item.emailHash !== values[':email'] ||
          item.consumed || !item.delivered || item.attempts >= values[':max']) conditional();
      item.attempts += 1;
      return { Attributes: { ...item } };
    } else {
      if (!item || item.consumed || item.ttl <= values[':now'] || item.emailHash !== values[':email'] ||
          item.codeHash !== values[':code'] || item.attempts > values[':max']) conditional();
      item.consumed = true;
    }
    return {};
  } };
  const auth = createEmailAuth({
    ddb, ses: { async send(command) { emails.push(command.input); } },
    table: 'rates', sender: 'signin@example.test', secret: 'test-secret-with-at-least-32-characters',
    allowlist: [], now: () => time, logger: { error() {} },
    createSession: async identity => {
      sessions.push(identity);
      return { statusCode: 200, body: identity };
    },
    response: (statusCode, body) => ({ statusCode, body }),
    ...overrides,
  });
  return {
    ...auth, records, emails, sessions,
    advance: seconds => { time += seconds * 1000; },
    code: () => emails.at(-1).Content.Simple.Body.Text.Data.match(/\b(\d{6})\b/)[1],
  };
}

test('email codes are normalized, hashed, and issue one verified session without exposing the code', async () => {
  const app = backend();
  const sent = await app.request({ email: ' Person@Example.Test ' }, ip);
  assert.equal(sent.statusCode, 200);
  assert.deepEqual(Object.keys(sent.body).sort(), ['expiresIn', 'requestId']);
  assert.deepEqual(app.emails[0].Destination.ToAddresses, ['person@example.test']);
  const challenge = app.records.get('emailauth#code#' + sent.body.requestId);
  assert.equal(challenge.code, undefined);
  assert.notEqual(challenge.codeHash, app.code());
  const verified = await app.verify({ email: 'PERSON@example.test', requestId: sent.body.requestId, code: app.code() }, ip);
  assert.equal(verified.statusCode, 200);
  assert.equal(verified.body.email, 'person@example.test');
  assert.match(verified.body.id, /^email#[0-9a-f]{64}$/);
  assert.equal((await app.verify({ email: 'person@example.test', requestId: sent.body.requestId, code: app.code() }, ip)).statusCode, 401);
  assert.equal(app.sessions.length, 1);
});

test('only one of concurrent correct-code verifications issues a session', async () => {
  const app = backend();
  const sent = await app.request({ email: 'person@example.test' }, ip);
  const body = { email: 'person@example.test', requestId: sent.body.requestId, code: app.code() };
  const results = await Promise.all([app.verify(body, ip), app.verify(body, ip)]);
  assert.deepEqual(results.map(result => result.statusCode).sort(), [200, 401]);
  assert.equal(app.sessions.length, 1);
});

test('sign-in email has branded HTML and a plain-text fallback with the same usable code', async () => {
  const app = backend();
  assert.equal((await app.request({ email: 'person@example.test' }, ip)).statusCode, 200);
  const message = app.emails[0].Content.Simple;
  const code = app.code();
  assert.ok(message.Body.Html.Data.includes('>' + code + '</p>'));
  assert.ok(message.Body.Text.Data.includes(code));
  for (const body of [message.Body.Text.Data, message.Body.Html.Data]) {
    assert.match(body, /10 minutes/);
    assert.match(body, /once/);
    assert.match(body, /do not share/i);
    assert.match(body, /ignore this email/i);
  }
  assert.match(message.Body.Html.Data, /<h1[^>]*>Your sign-in code<\/h1>/);
  assert.doesNotMatch(message.Body.Html.Data, /<(script|iframe|img)\b/i);
});

test('codes are bound to their email, expire after ten minutes, and allow at most five guesses', async () => {
  for (const scenario of ['email', 'expired', 'guesses']) {
    const app = backend();
    const sent = await app.request({ email: 'person@example.test' }, ip);
    const body = { email: 'person@example.test', requestId: sent.body.requestId, code: app.code() };
    if (scenario === 'email') body.email = 'other@example.test';
    if (scenario === 'expired') app.advance(600);
    if (scenario === 'guesses') {
      for (let i = 0; i < 5; i++) {
        assert.equal((await app.verify({ ...body, code: '000000' }, ip)).statusCode, 401);
      }
    }
    assert.equal((await app.verify(body, ip)).statusCode, 401);
    assert.equal(app.sessions.length, 0);
  }
});

test('resending has a cooldown and a per-address daily delivery cap', async () => {
  const app = backend();
  const body = { email: 'person@example.test' };
  assert.equal((await app.request(body, ip)).statusCode, 200);
  assert.equal((await app.request(body, ip)).statusCode, 429);
  for (let i = 0; i < 3; i++) {
    app.advance(61);
    assert.equal((await app.request(body, ip)).statusCode, 200);
  }
  app.advance(61);
  assert.equal((await app.request(body, ip)).statusCode, 429);
  assert.equal(app.emails.length, 4);
});

test('configuration, delivery, and database failures do not claim a code was sent or authenticate users', async () => {
  for (const overrides of [
    { sender: '' }, { secret: '' },
    { ses: { send: async () => { throw new Error('Delivery rejected'); } } },
    { ddb: { send: async () => { throw new Error('Database unavailable'); } } },
  ]) {
    const app = backend(overrides);
    const sent = await app.request({ email: 'person@example.test' }, ip);
    assert.equal(sent.statusCode, 503);
    assert.equal(sent.body.requestId, undefined);
    assert.equal(app.sessions.length, 0);
    for (const [key, item] of app.records) {
      if (key.includes('#code#')) assert.equal(item.delivered, false);
    }
  }
});

test('invalid addresses, missing source IPs, and existing allowlists block delivery', async () => {
  const app = backend({ allowlist: ['allowed@example.test'] });
  assert.equal((await app.request({ email: 'bad\r\n@example.test' }, ip)).statusCode, 400);
  assert.equal((await app.request({ email: 'allowed@example.test' }, null)).statusCode, 400);
  assert.equal((await app.request({ email: 'other@example.test' }, ip)).statusCode, 403);
  assert.equal(app.emails.length, 0);
});

function frontend(fetchHandler = async () => ({ ok: true, json: async () => ({}) })) {
  const storage = new Map();
  const nodes = new Map();
  const events = new Map();
  const windowEvents = new Map();
  let document;
  class Node {
    constructor(id = '') {
      this.id = id; this.style = {}; this.children = []; this.events = {};
      this.value = ''; this.attributes = {}; this.disabled = false;
    }
    set innerHTML(html) {
      this.html = html;
      this.children = [];
      for (const match of html.matchAll(/<([a-z]+)([^>]*\bid="([^"]+)"[^>]*)>/gi)) {
        const node = new Node(match[3]);
        node.hidden = /\bhidden\b/.test(match[2]);
        this.children.push(node);
      }
    }
    querySelector(selector) { return this.children.find(child => child.id === selector.slice(1)); }
    setAttribute(key, value) { this.attributes[key] = value; }
    appendChild(node) {
      this.children.push(node); node.parentNode = this;
      nodes.set(node.id, node);
      for (const child of node.children) nodes.set(child.id, child);
    }
    remove() {
      nodes.delete(this.id);
      for (const child of this.children) nodes.delete(child.id);
    }
    addEventListener(name, handler) { this.events[name] = handler; }
    focus() { document.activeElement = this; }
  }
  document = {
    activeElement: new Node(), body: new Node(),
    createElement: () => new Node(),
    getElementById: id => nodes.get(id) || null,
    querySelectorAll: () => [],
    addEventListener: (name, handler) => events.set(name, handler),
    removeEventListener: name => events.delete(name),
  };
  const context = vm.createContext({
    document, console, fetch: fetchHandler, AbortController,
    chrome: { runtime: { getURL: name => 'chrome-extension://test/' + name } },
    setTimeout, clearTimeout, URL, URLSearchParams,
    localStorage: { getItem: key => storage.get(key) || null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) },
    CustomEvent: class { constructor(type) { this.type = type; } },
    addEventListener: (name, handler) => windowEvents.set(name, handler),
    dispatchEvent: event => { const handler = windowEvents.get(event.type); if (handler) handler(event); },
  });
  context.window = context;
  vm.runInContext(fs.readFileSync(path.join(root, 'vendor/auth.js'), 'utf8'), context);
  return { context, nodes, events, windowEvents, storage };
}

const tick = () => new Promise(resolve => setImmediate(resolve));

test('optional analytics stays off until allowed, excludes raw questions, and stops after withdrawal', async () => {
  const app = frontend();
  const hits = [];
  const intervals = new Set();
  const localSession = new Map();
  app.context.sessionStorage = {
    getItem: key => localSession.get(key) || '',
    setItem: (key, value) => localSession.set(key, value),
    removeItem: key => localSession.delete(key)
  };
  app.context.setInterval = () => { intervals.add(1); return 1; };
  app.context.clearInterval = id => intervals.delete(id);
  app.context.chrome.storage = { local: { get: (_, cb) => cb({ ts_ecid: '12345678' }) } };
  app.context.fetch = async url => { hits.push(new URL(url)); };
  vm.runInContext(fs.readFileSync(path.join(root, 'vendor/analytics.js'), 'utf8'), app.context);
  const analytics = app.context.TagScannerAnalytics;
  analytics.track('Before consent');
  analytics.page('Before consent');
  analytics.startHeartbeat();
  assert.equal(hits.length, 0);
  assert.equal(intervals.size, 0);
  analytics.showPrivacyChoices();
  app.nodes.get('ts-analytics-allow').events.click();
  assert.equal(app.context.TagScannerAuth.hasAnalyticsConsent(), true);
  analytics.track('Question', { v8: 'private question' });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].searchParams.has('v8'), false);
  analytics.startHeartbeat();
  assert.equal(intervals.size, 1);
  localSession.set('ts_session_start_ms', '123');
  analytics.showPrivacyChoices();
  app.nodes.get('ts-analytics-decline').events.click();
  assert.equal(app.context.TagScannerAuth.hasAnalyticsConsent(), false);
  assert.equal(intervals.size, 0);
  assert.equal(localSession.has('ts_session_start_ms'), false);
  analytics.track('After withdrawal');
  assert.equal(hits.length, 1);
});

test('withdrawing analytics during asynchronous identity retrieval prevents the pending request', () => {
  const app = frontend();
  let completeIdentity;
  const hits = [];
  app.storage.set('tagscanner_analytics_consent_v1', 'granted');
  app.context.sessionStorage = { getItem: () => '' };
  app.context.chrome.storage = { local: { get: (_, cb) => { completeIdentity = cb; } } };
  app.context.fetch = async url => { hits.push(url); };
  vm.runInContext(fs.readFileSync(path.join(root, 'vendor/analytics.js'), 'utf8'), app.context);
  app.context.TagScannerAnalytics.track('Pending');
  app.storage.set('tagscanner_analytics_consent_v1', 'denied');
  completeIdentity({ ts_ecid: 'existing-ecid' });
  assert.equal(hits.length, 0);
});

test('custom endpoints request only their host and reject unsafe URLs or denied permissions', async () => {
  const app = frontend();
  const requests = [];
  app.context.chrome.permissions = { request: async request => { requests.push(request); return true; } };
  await app.context.TagScannerAuth.requestHostPermission('http://127.0.0.1:11434/api/generate');
  assert.deepEqual(Array.from(requests[0].origins), ['http://127.0.0.1/*']);
  await app.context.TagScannerAuth.requestHostPermission('https://example.test/ai');
  assert.deepEqual(Array.from(requests[1].origins), ['https://example.test/*']);
  await app.context.TagScannerAuth.requestHostPermission(['https://source.test/file.js', 'https://target.test/file.js']);
  assert.deepEqual(Array.from(requests[2].origins), ['https://source.test/*', 'https://target.test/*']);
  for (const url of ['http://example.test/ai', 'https://user:secret@example.test', 'javascript:alert(1)']) {
    await assert.rejects(app.context.TagScannerAuth.requestHostPermission(url), /HTTPS/);
  }
  assert.equal(requests.length, 3);
  app.context.chrome.permissions.request = async () => false;
  await assert.rejects(app.context.TagScannerAuth.requestHostPermission('https://example.test'), /declined/);
});

test('custom AI consent requests host access only from the allow button; cancellation shares nothing', async () => {
  const app = frontend();
  const requests = [];
  app.context.chrome.permissions = { request: async request => { requests.push(request); return true; } };
  const consent = app.context.TagScannerAuth.requestCustomAIConsent('https://example.test/ai');
  assert.equal(requests.length, 0);
  assert.equal(app.nodes.get('ts-custom-ai-endpoint').textContent, 'https://example.test/ai');
  await app.nodes.get('ts-custom-ai-allow').events.click();
  assert.equal(await consent, true);
  assert.equal(requests.length, 1);
  const cancelled = app.context.TagScannerAuth.requestCustomAIConsent('https://another.test/ai');
  app.nodes.get('ts-custom-ai-cancel').events.click();
  assert.equal(await cancelled, false);
  assert.equal(requests.length, 1);
});

function reminderFrontend(options = {}) {
  const app = frontend();
  const timers = new Map();
  let timerId = 0;
  let time = 0;
  function schedule(callback, delay, repeat) {
    const id = ++timerId;
    timers.set(id, { callback, delay, repeat, at: time + delay });
    return id;
  }
  app.context.setTimeout = (callback, delay) => schedule(callback, delay, false);
  app.context.setInterval = (callback, delay) => schedule(callback, delay, true);
  app.context.clearTimeout = app.context.clearInterval = id => timers.delete(id);
  const data = new Map([['launch_property_name', options.noProperty ? '' : 'Test Property']]);
  app.context.sessionStorage = { getItem: key => data.get(key) || null };
  app.context.document.visibilityState = 'visible';
  if (options.dismissed) app.storage.set('tagscanner_welcome_seen_v1', '1');
  if (options.signedIn) app.storage.set('tagscanner_session', JSON.stringify({
    sessionToken: 'saved-token', userId: 'saved-user', expiresAt: Date.now() + 60000
  }));
  vm.runInContext(fs.readFileSync(path.join(root, 'sidebar.js'), 'utf8'), app.context);
  app.events.get('DOMContentLoaded')();
  return { ...app, timers, data, advanceTime(milliseconds) {
    const target = time + milliseconds;
    while (true) {
      const next = Array.from(timers).filter(([, timer]) => timer.at <= target)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      const [id, timer] = next;
      time = timer.at;
      if (timer.repeat) timer.at += timer.delay;
      else timers.delete(id);
      timer.callback();
    }
    time = target;
  } };
}

test('download sign-in gate verifies email and retains resend/change-email controls', async () => {
  const requests = [];
  const app = frontend(async (url, options) => {
    const body = JSON.parse(options.body);
    requests.push(body);
    return { ok: true, json: async () => body.type === 'emailAuthRequest'
      ? { requestId: 'request-id' }
      : { sessionToken: 'verified-token', userId: 'email-user', email: body.email } };
  });
  const pending = app.context.TagScannerAuth.requireSignIn();
  const email = app.nodes.get('ts-signin-email');
  email.value = 'person@example.test';
  const form = app.nodes.get('ts-email-form');
  form.events.submit({ preventDefault() {} });
  await tick();
  assert.equal(app.context.TagScannerAuth.getSession(), null);
  assert.equal(app.nodes.get('ts-code-area').hidden, false);
  app.nodes.get('ts-resend-code').events.click();
  await tick();
  assert.equal(requests.length, 2);
  app.nodes.get('ts-change-email').events.click();
  assert.equal(app.nodes.get('ts-code-area').hidden, true);
  assert.equal(email.readOnly, false);
  form.events.submit({ preventDefault() {} });
  await tick();
  app.nodes.get('ts-signin-code').value = '123456';
  form.events.submit({ preventDefault() {} });
  const session = await pending;
  assert.equal(session.sessionToken, 'verified-token');
  assert.equal(app.context.TagScannerAuth.getSession().email, 'person@example.test');
  assert.equal(requests.at(-1).type, 'emailAuthVerify');
  assert.equal(app.nodes.has('ts-signin-overlay'), false);
});

test('download gate reuses a current session without prompting or calling the backend', async () => {
  const app = frontend(async () => { throw new Error('Unexpected auth request'); });
  const session = { sessionToken: 'saved-token', userId: 'saved-user', expiresAt: Date.now() + 60000 };
  app.storage.set('tagscanner_session', JSON.stringify(session));
  assert.equal((await app.context.TagScannerAuth.requireSignIn()).sessionToken, 'saved-token');
  assert.equal(app.nodes.has('ts-signin-overlay'), false);
});

test('reopening after a few days keeps the session, but explicit sign-out removes it', async () => {
  const original = frontend();
  const now = Date.now();
  original.context.TagScannerAuth.saveSession({
    sessionToken: 'saved-token', userId: 'saved-user', email: 'person@example.test',
    expiresAt: now + 30 * 24 * 60 * 60 * 1000
  });
  const reopened = frontend();
  for (const [key, value] of original.storage) reopened.storage.set(key, value);
  reopened.context.Date = class extends Date { static now() { return now + 7 * 24 * 60 * 60 * 1000; } };
  assert.equal((await reopened.context.TagScannerAuth.requireSignIn()).sessionToken, 'saved-token');
  assert.equal(reopened.nodes.has('ts-signin-overlay'), false);
  reopened.context.TagScannerAuth.signOut();
  assert.equal(reopened.context.TagScannerAuth.getSession(), null);
  assert.equal(reopened.storage.has('tagscanner_user'), false);
  assert.equal(reopened.storage.has('tagscanner_session'), false);
});

test('expired or incomplete sessions prompt again and skipping does not unlock downloads', async () => {
  for (const session of [
    { sessionToken: 'expired-token', userId: 'saved-user', expiresAt: Date.now() - 1 },
    { email: 'person@example.test' }
  ]) {
    const app = frontend();
    app.storage.set('tagscanner_session', JSON.stringify(session));
    const pending = app.context.TagScannerAuth.requireSignIn();
    assert.equal(app.nodes.has('ts-signin-overlay'), true);
    assert.match(app.nodes.get('ts-signin-overlay').html, /id="ts-signin-cancel"[^>]*>Cancel<\/button>/);
    app.nodes.get('ts-signin-cancel').events.click();
    assert.equal(await pending, null);
  }
});

test('successful sign-in notifies same-page tracking and refreshes the sidebar', async () => {
  const app = frontend();
  const analyticsEvents = [];
  const notifications = [];
  let refreshes = 0;
  app.context.parent = {
    TagScannerAnalytics: { track: (...args) => analyticsEvents.push(args) },
    TagScannerSidebar: { refreshAuthState() { refreshes++; } }
  };
  app.context.CustomEvent = class { constructor(type) { this.type = type; } };
  app.context.dispatchEvent = event => notifications.push(event.type);
  app.context.TagScannerAuth.saveSession({
    sessionToken: 'verified-token', userId: 'verified-user', email: 'person@example.test', expiresAt: Date.now() + 60000
  });
  assert.equal(app.context.TagScannerAuth.getSession().userId, 'verified-user');
  assert.equal(analyticsEvents.length, 1);
  assert.equal(analyticsEvents[0][0], 'Auth:Sign In');
  assert.deepEqual(notifications, ['tagscanner-auth-changed']);
  assert.equal(refreshes, 1);
});

test('Analytics keeps the anonymous ECID and adds only the verified ID and hashed email after sign-in', async () => {
  const app = frontend();
  app.storage.set('tagscanner_analytics_consent_v1', 'granted');
  const hits = [];
  const ecid = '12345678901234567890123456789012345678';
  let signedInHit;
  const recorded = new Promise(resolve => { signedInHit = resolve; });
  app.context.crypto = require('node:crypto').webcrypto;
  app.context.TextEncoder = TextEncoder;
  app.context.sessionStorage = { getItem: () => '' };
  app.context.chrome = { storage: { local: {
    get(key, callback) { callback({ ts_ecid: ecid }); },
    set() { throw new Error('Existing ECID must not be replaced'); }
  } } };
  app.context.fetch = async url => {
    hits.push(new URL(url));
    if (hits.length === 2) signedInHit();
  };
  vm.runInContext(fs.readFileSync(path.join(root, 'vendor/analytics.js'), 'utf8'), app.context);
  app.context.TagScannerAnalytics.track('Browse');
  app.context.TagScannerAuth.saveSession({
    sessionToken: 'private-token', userId: 'verified-user', email: 'Person@Example.Test', expiresAt: Date.now() + 60000
  });
  await recorded;
  assert.equal(hits[0].searchParams.get('mid'), ecid);
  assert.equal(hits[0].searchParams.get('vid'), null);
  assert.equal(hits[1].searchParams.get('mid'), ecid);
  assert.equal(hits[1].searchParams.get('vid'), 'verified-user');
  assert.equal(hits[1].searchParams.get('v7'), require('node:crypto').createHash('sha256').update('person@example.test').digest('hex'));
  assert.ok(!hits[1].href.includes('private-token'));
  assert.ok(!hits[1].href.includes('Person'));
});

test('skipping sign-in discards late verification results without storing a session', async () => {
  let complete;
  const app = frontend(async (url, options) => {
    const body = JSON.parse(options.body);
    if (body.type === 'emailAuthRequest') return { ok: true, json: async () => ({ requestId: 'request-id' }) };
    return new Promise(resolve => { complete = () => resolve({
      ok: true, json: async () => ({ sessionToken: 'late-token', userId: 'user', email: body.email }),
    }); });
  });
  const pending = app.context.TagScannerAuth.signIn();
  const rejected = assert.rejects(pending, error => error.name === 'AbortError');
  app.nodes.get('ts-signin-email').value = 'person@example.test';
  const form = app.nodes.get('ts-email-form');
  form.events.submit({ preventDefault() {} });
  await tick();
  app.nodes.get('ts-signin-code').value = '123456';
  form.events.submit({ preventDefault() {} });
  await tick();
  app.nodes.get('ts-signin-cancel').events.click();
  await rejected;
  complete();
  await tick();
  assert.equal(app.context.TagScannerAuth.getSession(), null);
  assert.equal(app.nodes.has('ts-signin-overlay'), false);
});

test('delivery errors stay visible and the optional dialog remains skippable', async () => {
  const app = frontend(async () => ({ ok: false, status: 503, json: async () => ({ error: 'Email sending not configured.' }) }));
  const pending = app.context.TagScannerAuth.signIn();
  const rejected = assert.rejects(pending, error => error.name === 'AbortError');
  app.nodes.get('ts-signin-email').value = 'person@example.test';
  app.nodes.get('ts-email-form').events.submit({ preventDefault() {} });
  await tick();
  assert.equal(app.nodes.get('ts-signin-error').textContent, 'Email sending not configured.');
  assert.equal(app.nodes.get('ts-code-area').hidden, true);
  assert.equal(app.nodes.get('ts-email-submit').disabled, false);
  app.nodes.get('ts-signin-cancel').events.click();
  await rejected;
});

test('first opening shows no sign-in prompt; the reminder appears only after 60 seconds of property browsing', () => {
  const app = reminderFrontend();
  assert.equal(app.nodes.has('ts-welcome-signin'), false);
  app.advanceTime(59999);
  assert.equal(app.nodes.has('ts-welcome-signin'), false);
  app.advanceTime(1);
  const reminder = app.nodes.get('ts-welcome-signin');
  assert.ok(reminder);
  assert.equal(reminder.attributes.role, 'status');
  assert.match(reminder.html, /Browsing stays available without an account/);
  assert.equal(app.nodes.has('ts-welcome-skip'), false);
  assert.equal(app.nodes.has('ts-signin-overlay'), false);
  app.advanceTime(11999);
  assert.equal(app.nodes.has('ts-welcome-signin'), true);
  app.advanceTime(1);
  assert.equal(app.storage.get('tagscanner_welcome_seen_v1'), '1');
  assert.equal(app.nodes.has('ts-welcome-signin'), false);
  assert.equal(app.context.TagScannerAuth.getSession(), null);
});

test('closing the delayed reminder remembers dismissal without signing in or showing it on reopening', () => {
  const app = reminderFrontend();
  app.advanceTime(60000);
  const welcome = app.nodes.get('ts-welcome-signin');
  assert.match(welcome.html, /id="ts-welcome-close" type="button" aria-label="Close sign-in reminder"/);
  app.nodes.get('ts-welcome-close').events.click();
  assert.equal(app.nodes.has('ts-welcome-signin'), false);
  assert.equal(app.storage.get('tagscanner_welcome_seen_v1'), '1');
  assert.equal(app.timers.size, 0);
  const reopened = reminderFrontend({ dismissed: true });
  reopened.advanceTime(120000);
  assert.equal(reopened.nodes.has('ts-welcome-signin'), false);
  assert.equal(reopened.timers.size, 0);
  assert.equal(app.context.TagScannerAuth.getSession(), null);
});

test('background time and time without detected Tags do not count toward the sign-in reminder', () => {
  const app = reminderFrontend({ noProperty: true });
  app.advanceTime(60000);
  assert.equal(app.nodes.has('ts-welcome-signin'), false);
  app.data.set('launch_property_name', 'No Launch Code');
  app.advanceTime(60000);
  assert.equal(app.nodes.has('ts-welcome-signin'), false);
  app.data.set('launch_property_name', 'Test Property');
  app.context.document.visibilityState = 'hidden';
  app.advanceTime(60000);
  assert.equal(app.nodes.has('ts-welcome-signin'), false);
  app.context.document.visibilityState = 'visible';
  app.advanceTime(59999);
  assert.equal(app.nodes.has('ts-welcome-signin'), false);
  app.advanceTime(1);
  assert.equal(app.nodes.has('ts-welcome-signin'), true);
});

test('refresh and release-note dialogs prevent the delayed reminder from appearing', () => {
  for (const id of ['refresh-modal', 'release-notes-modal', 'ts-privacy-choices', 'ts-consent-overlay']) {
    const app = reminderFrontend();
    const modal = app.context.document.createElement('div');
    modal.id = id;
    modal.style.display = 'flex';
    app.context.document.body.appendChild(modal);
    app.advanceTime(60000);
    assert.equal(app.nodes.has('ts-welcome-signin'), false);
    modal.style.display = 'none';
    app.advanceTime(60000);
    assert.equal(app.nodes.has('ts-welcome-signin'), true);
  }
});

test('starting the download sign-in gate cancels the reminder even if the user cancels sign-in', async () => {
  const app = reminderFrontend();
  app.advanceTime(30000);
  const pending = app.context.TagScannerAuth.requireSignIn();
  app.advanceTime(120000);
  assert.equal(app.nodes.has('ts-welcome-signin'), false);
  app.nodes.get('ts-signin-cancel').events.click();
  assert.equal(await pending, null);
  assert.equal(app.timers.size, 0);
});

test('starting sign-in from an iframe removes an already visible reminder and its timer', async () => {
  const app = reminderFrontend();
  app.advanceTime(60000);
  assert.equal(app.nodes.has('ts-welcome-signin'), true);
  const iframe = frontend();
  iframe.context.parent = app.context;
  const pending = iframe.context.TagScannerAuth.requireSignIn();
  assert.equal(app.nodes.has('ts-welcome-signin'), false);
  assert.equal(app.timers.size, 0);
  iframe.nodes.get('ts-signin-cancel').events.click();
  assert.equal(await pending, null);
});

test('signed-in users and closed app sessions do not receive sign-in reminders', () => {
  const signedIn = reminderFrontend({ signedIn: true });
  signedIn.advanceTime(60000);
  assert.equal(signedIn.nodes.has('ts-welcome-signin'), false);
  assert.equal(signedIn.timers.size, 0);
  const closed = reminderFrontend();
  closed.windowEvents.get('pagehide')();
  closed.advanceTime(60000);
  assert.equal(closed.nodes.has('ts-welcome-signin'), false);
  assert.equal(closed.timers.size, 0);
});

test('sign-in success notification has an accessible close button and can be dismissed before its timer', () => {
  const app = frontend();
  let timedDismiss;
  app.context.setTimeout = callback => { timedDismiss = callback; };
  const source = fs.readFileSync(path.join(root, 'sidebar.js'), 'utf8');
  const start = source.indexOf('function showPostSignInBanner()');
  const end = source.indexOf('// ── Share & Invite', start);
  vm.runInContext(source.slice(start, end), app.context);
  app.context.showPostSignInBanner();
  assert.match(app.nodes.get('post-signin-banner').html, /type="button" aria-label="Close sign-in notification"/);
  app.nodes.get('post-signin-close').events.click();
  assert.equal(app.nodes.has('post-signin-banner'), false);
  timedDismiss();
  assert.equal(app.nodes.has('post-signin-banner'), false);
});
