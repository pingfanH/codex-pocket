import { AccessControl } from '../src/server/access.js';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import assert from 'node:assert/strict';
import { mockDaemon } from './mock.js';
import { Transport } from '../src/daemon/transport.js';
import { DaemonAdapter } from '../src/daemon/adapter.js';
import { createApp } from '../src/server/app.js';

test('local API rejects cross-origin reads/writes/events and arbitrary targets; SSE and shutdown lifecycle', async t => {
  const mock = await mockDaemon(); const adapter = new DaemonAdapter(new Transport(mock.socket)); await adapter.transport.connect();
  const access = new AccessControl(`${mock.directory}/access`);
  const app = createApp(adapter, 44317, { access }); await new Promise<void>(resolve => app.server.listen(44317, '127.0.0.1', resolve));
  t.after(async () => { await app.close(); await mock.close(); });
  const paired = await fetch(app.origin + '/api/pair', { method: 'POST', headers: { Origin: app.origin, 'Content-Type': 'application/json', 'X-Pocket-Request': '1' }, body: JSON.stringify({ code: access.pairingCode() }) });
  const cookie = paired.headers.get('set-cookie')!.split(';')[0];
  const navigation = await fetch(app.origin + '/', { headers: { Origin: 'https://outside.example', 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(navigation.status, 200); assert.match(await navigation.text(), /Pair this device/);
  assert.equal((await fetch(app.origin + '/api/status', { headers: { 'Sec-Fetch-Site': 'cross-site', Cookie: cookie } })).status, 403);
  const authenticatedFetch: typeof fetch = (url, options = {}) => fetch(url, { ...options, headers: { Cookie: cookie, ...options.headers } });
  for (const path of ['/api/status', '/api/threads', '/api/threads/thread-1/events']) {
    assert.equal((await authenticatedFetch(app.origin + path, { headers: { Origin: 'https://attacker.example' } })).status, 403);
  }
  assert.equal(await new Promise(resolve => { httpRequest(app.origin + '/api/status', { headers: { Host: 'attacker.example' } }, response => { response.resume(); resolve(response.statusCode); }).end(); }), 403);
  assert.equal((await authenticatedFetch(app.origin + '/api/threads/unloaded/history')).status, 404);
  const send = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: '  exact\ntext  ', clientSubmissionId: 'id-1' }) };
  assert.equal((await authenticatedFetch(app.origin + '/api/threads/thread-1/messages', send)).status, 403);
  const rejected = await authenticatedFetch(app.origin + '/api/threads/thread-1/messages', { ...send, headers: { ...send.headers, Origin: app.origin, 'X-Pocket-Request': '1' } });
  assert.equal(rejected.status, 200); assert.ok((await rejected.json() as any).turnId);
  const stopUrl = app.origin + '/api/threads/thread-1/interrupt';
  const stopHeaders = { Origin: app.origin, 'Content-Type': 'application/json', 'X-Pocket-Request': '1' };
  const stop = (turnId: string) => ({ method: 'POST', headers: stopHeaders, body: JSON.stringify({ turnId }) });
  assert.equal((await fetch(stopUrl, stop('sent-1'))).status, 401);
  assert.equal((await authenticatedFetch(stopUrl, { ...stop('sent-1'), headers: { ...stopHeaders, Origin: 'https://other.example' } })).status, 403);
  assert.equal((await authenticatedFetch(stopUrl, stop('sent-1'))).status, 409);
  mock.status('active');
  assert.equal((await authenticatedFetch(stopUrl, stop(''))).status, 400);
  assert.equal((await authenticatedFetch(stopUrl, stop('earlier-turn'))).status, 409);
  assert.equal(mock.calls.filter(call => call.method === 'turn/interrupt').length, 0);
  assert.deepEqual(await (await authenticatedFetch(stopUrl, stop('sent-1'))).json(), { threadId: 'thread-1', turnId: 'sent-1' });
  assert.deepEqual(mock.calls.filter(call => call.method === 'turn/interrupt').map(call => call.params), [{ threadId: 'thread-1', turnId: 'sent-1' }]);
  mock.status('idle');
  const cancel = new AbortController(); const events = await authenticatedFetch(app.origin + '/api/threads/thread-1/events', { signal: cancel.signal });
  const reader = events.body!.getReader(); assert.match(new TextDecoder().decode((await reader.read()).value), /event: ready/);
  mock.notice({ method: 'item/agentMessage/delta', params: { threadId: 'thread-1', delta: 'sensitive' } });
  const notice = new TextDecoder().decode((await reader.read()).value); assert.match(notice, /event: change/); assert.doesNotMatch(notice, /sensitive/);
  const outcome = await authenticatedFetch(app.origin + '/api/submissions/id-1'); assert.equal(outcome.status, 200); assert.equal((await outcome.json() as any).state, 'completed');
  assert.equal((await authenticatedFetch(app.origin + '/api/submissions/not-retained')).status, 404);
  access.pairingCode(true);
  mock.notice({ method: 'item/completed', params: { threadId: 'thread-1' } });
  assert.equal((await reader.read()).done, true);
  cancel.abort(); assert.equal(mock.calls.some(c => c.method === 'thread/unsubscribe'), false);
});

test('question reply API requires pairing and CSRF and rejects forged/stale targets', async t => {
  const mock = await mockDaemon(); const adapter = new DaemonAdapter(new Transport(mock.socket)); await adapter.transport.connect();
  const access = new AccessControl(`${mock.directory}/access`);
  const app = createApp(adapter, 44326, { access }); await new Promise<void>(resolve => app.server.listen(44326, '127.0.0.1', resolve));
  t.after(async () => { await app.close(); await mock.close(); });
  mock.status('active'); mock.turnMode('hold');
  mock.entries([{ turnId: 'sent-0', item: { id: 'async-q', type: 'agentMessage', delivery: 'async', questions: [{ title: 'Which color?' }] } }]);
  const question = { itemId: 'async-q', turnId: 'sent-0' };
  const headers = { Origin: app.origin, 'Content-Type': 'application/json', 'X-Pocket-Request': '1' };
  const body = JSON.stringify({ text: 'Blue', question, clientSubmissionId: 'api-reply' });
  assert.equal((await fetch(app.origin + '/api/threads/thread-1/messages', { method: 'POST', headers, body })).status, 401);
  const paired = await fetch(app.origin + '/api/pair', { method: 'POST', headers, body: JSON.stringify({ code: access.pairingCode() }) });
  const cookie = paired.headers.get('set-cookie')!.split(';')[0];
  assert.equal((await fetch(app.origin + '/api/threads/thread-1/messages', { method: 'POST', headers: { ...headers, Origin: 'https://outside.example', Cookie: cookie }, body })).status, 403);
  const send = (value: unknown) => fetch(app.origin + '/api/threads/thread-1/messages', { method: 'POST', headers: { ...headers, Cookie: cookie }, body: JSON.stringify(value) });
  assert.equal((await send({ text: 'Blue', question: { itemId: 'fake', turnId: 'sent-0' }, clientSubmissionId: 'fake' })).status, 409);
  const response = await send(JSON.parse(body)); assert.equal(response.status, 200); assert.equal((await response.json() as any).state, 'accepted');
  assert.equal((await send({ text: 'Again', question, clientSubmissionId: 'again' })).status, 409);
  const followup = await send({ text: 'Also check this', expectedTurnId: 'sent-0', clientSubmissionId: 'api-followup' });
  assert.equal(followup.status, 200); assert.equal((await followup.json() as any).state, 'accepted');
  assert.equal((await send({ text: 'Stale', expectedTurnId: 'old', clientSubmissionId: 'api-stale-followup' })).status, 409);
  assert.equal(mock.calls.filter(c => c.method === 'turn/steer').length, 2);
  assert.equal(mock.calls.filter(c => c.method === 'turn/start').length, 0);
});

test('web-issued Android codes require an authenticated browser and are scoped to one Android pairing', async t => {
  const mock = await mockDaemon();
  const adapter = new DaemonAdapter(new Transport(mock.socket));
  await adapter.transport.connect();
  const access = new AccessControl(`${mock.directory}/access`);
  const address = 'http://192.168.1.10:9444';
  const app = createApp(adapter, 44331, { access, mobileOrigins: [address] });
  await new Promise<void>(resolve => app.server.listen(44331, '127.0.0.1', resolve));
  t.after(async () => { await app.close(); await mock.close(); });
  const headers = { Origin: app.origin, 'X-Pocket-Request': '1', 'Content-Type': 'application/json' };
  const post = (path: string, body: object, extra = {}) => fetch(app.origin + path, {
    headers: { ...headers, ...extra }, method: 'POST', body: JSON.stringify(body),
  });
  const path = '/api/pairing/android';
  assert.equal((await post(path, { address })).status, 401);
  const browser = await post('/api/pair', { code: access.pairingCode() });
  const cookie = { Cookie: browser.headers.get('set-cookie')!.split(';')[0] };
  assert.equal((await post(path, { address }, { ...cookie, Origin: 'https://elsewhere.example' })).status, 403);
  assert.equal((await post(path, { address: 'https://external.example' }, cookie)).status, 400);
  const unrelated = access.pairingCode();
  const result = await post(path, { address }, cookie);
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  const { code, image, expiresAt } = await result.json() as { code: string; image: string; expiresAt: number };
  assert.match(image, /^data:image\/png;base64,/);
  assert.ok(expiresAt > Date.now());
  assert.equal((await post('/api/pair', { code })).status, 401);
  const androidHeaders = { 'X-Pocket-Client': 'lunel-android', 'Content-Type': 'application/json' };
  const pairDevice = (value: string) => fetch(app.origin + '/api/mobile/pair', {
    headers: androidHeaders, method: 'POST', body: JSON.stringify({ code: value }),
  });
  assert.equal((await pairDevice(code)).status, 200);
  assert.equal((await pairDevice(code)).status, 401);
  assert.equal((await pairDevice(unrelated)).status, 200);
});

test('Android pairing and bearer routes work over HTTP independently of browser sessions', async t => {
  const mock = await mockDaemon();
  const adapter = new DaemonAdapter(new Transport(mock.socket));
  await adapter.transport.connect();
  const access = new AccessControl(`${mock.directory}/access`);
  const app = createApp(adapter, 44330, { access });
  await new Promise<void>(resolve => app.server.listen(44330, '127.0.0.1', resolve));
  t.after(async () => { await app.close(); await mock.close(); });

  const headers = { 'X-Pocket-Client': 'lunel-android', 'Content-Type': 'application/json' };
  const code = access.pairingCode();
  const body = JSON.stringify({ code });
  const pair = () => fetch(app.origin + '/api/mobile/pair', { method: 'POST', headers, body });
  const unauth = await fetch(app.origin + '/api/mobile/threads', { headers });
  assert.equal(unauth.status, 401);
  const browserHeaders: Record<string, string>[] = [{ Origin: app.origin }, { 'Sec-Fetch-Site': 'same-origin' }];
  for (const browser of browserHeaders) {
    assert.equal((await fetch(app.origin + '/api/mobile/pair', {
      method: 'POST', headers: { ...headers, ...browser }, body,
    })).status, 403);
  }
  const paired = await pair();
  assert.equal(paired.status, 200);
  assert.equal(paired.headers.get('set-cookie'), null);
  const { token } = await paired.json() as { token: string };
  assert.match(token, /^[0-9a-f]{64}$/);
  const auth = { ...headers, Authorization: 'Bearer ' + token };
  const get = (path: string) => fetch(app.origin + '/api/mobile/' + path, { headers: auth });
  const post = (path: string, value: object) => fetch(app.origin + '/api/mobile/' + path, {
    method: 'POST', headers: auth, body: JSON.stringify(value),
  });
  assert.equal((await pair()).status, 401);
  assert.equal((await fetch(app.origin + '/api/threads', { headers: auth })).status, 401);
  assert.equal((await get('saved-threads')).status, 200);
  assert.equal((await fetch(app.origin + '/api/mobile/thread-activity', { headers })).status, 401);
  mock.saved([]);
  mock.metadata('thread-1', { name: null, preview: '', status: { type: 'active' } });
  const priorTurn = { id: 'previous-turn', status: 'completed', completedAt: 1760000000 };
  mock.historyFixture({ turns: [{ id: 'current-turn', status: 'inProgress' }, priorTurn], entries: [] });
  const activityResponse = await get('thread-activity');
  assert.equal(activityResponse.status, 200);
  const activity = await activityResponse.json() as import('../src/daemon/types.js').ThreadActivity[];
  const active = activity.find(row => row.id === 'thread-1');
  assert.equal(active?.status.type, 'active');
  assert.equal(active?.latestTurn?.id, 'current-turn');
  assert.deepEqual(active?.recentTurns, [priorTurn]);
  assert.deepEqual((await (await get('saved-threads?metadataOnly=1')).json()), { data: [], nextCursor: null });
  assert.equal((await adapter.list()).some(row => 'recentTurns' in row), false);
  assert.equal(mock.calls.some(call => call.method === 'thread/resume'), false);
  const continuous = 'threads/thread-1/continuous';
  assert.equal((await fetch(app.origin + '/api/mobile/' + continuous, {
    method: 'POST', headers, body: JSON.stringify({ enabled: true }),
  })).status, 401);
  assert.equal((await post(continuous, { enabled: 'true' })).status, 400);
  assert.equal((await post('threads/unloaded/continuous', { enabled: true })).status, 404);
  assert.deepEqual(await (await post(continuous, { enabled: true })).json(), { continuousMode: true });
  assert.equal((await (await get('threads/thread-1/history')).json() as { continuousMode: boolean }).continuousMode, true);
  assert.equal((await (await get('threads/thread-2/history')).json() as { continuousMode: boolean }).continuousMode, false);
  assert.deepEqual(await (await post(continuous, { enabled: false })).json(), { continuousMode: false });
  mock.historyFixture(undefined);
  mock.saved([{ id: 'thread-1', name: 'Scratch conversation', cwd: '/scratch', preview: 'Hello', updatedAt: 1, status: { type: 'idle' } }]);
  mock.metadata('thread-1', { model: 'openai/mock-deep', reasoningEffort: 'high' });
  const history = await get('threads/thread-1/history');
  assert.equal(history.status, 200);
  const { thread } = await history.json() as { thread: { model: string; reasoningEffort: string } };
  assert.equal(thread.model, 'openai/mock-deep');
  assert.equal(thread.reasoningEffort, 'high');
  const draft = { clientRequestId: randomUUID(), directory: mock.directory, text: '' };
  const created = await post('new-session', draft);
  assert.equal(created.status, 200);
  const empty = await created.json() as { state: string; thread: { id: string }; submission?: unknown };
  assert.equal(empty.state, 'created');
  assert.ok(empty.thread.id);
  assert.equal(empty.submission, undefined);
  assert.deepEqual(await (await post('new-session', draft)).json(), empty);
  mock.notMaterialized(empty.thread.id);
  const firstHistory = await get(`threads/${empty.thread.id}/history`);
  assert.equal(firstHistory.status, 200);
  const unmaterialized = await firstHistory.json() as { data: unknown[]; nextCursor: string | null; question: unknown };
  assert.deepEqual(unmaterialized.data, []);
  assert.equal(unmaterialized.nextCursor, null);
  assert.equal(unmaterialized.question, null);
  adapter.transport.close();
  await adapter.transport.connect();
  const afterReconnect = await get(`threads/${empty.thread.id}/history`);
  assert.equal(afterReconnect.status, 200);
  assert.deepEqual((await afterReconnect.json() as { data: unknown[] }).data, []);
  assert.equal((await get(`threads/${empty.thread.id}/history?cursor=old-page`)).status, 503);
  assert.equal(mock.calls.filter(call => call.method === 'thread/start').length, 1);
  assert.equal(mock.calls.filter(call => call.method === 'turn/start').length, 0);
  assert.equal((await fetch(app.origin + '/api/mobile/models', { headers })).status, 401);
  const catalog = await (await get('models')).json() as { models: { id: string }[] };
  assert.deepEqual(catalog.models.map(model => model.id), ['mock-fast', 'mock-deep']);
  assert.equal(mock.calls.filter(call => call.method === 'model/list').length, 2);
  const write = (clientSubmissionId: string, options?: object) =>
    post('threads/thread-1/messages', { clientSubmissionId, text: 'Mobile settings test', options });
  assert.equal((await write('bad-model', { model: 'not-in-catalog' })).status, 400);
  assert.equal((await write('bad-effort', { model: 'mock-fast', effort: 'high' })).status, 400);
  assert.equal((await write('raw-policy', { sandboxPolicy: 'dangerFullAccess' })).status, 400);
  assert.equal((await write('bad-permission', { permission: 'unknown' })).status, 400);
  assert.equal(mock.calls.filter(call => call.method === 'turn/start').length, 0);

  const options = { model: 'mock-deep', effort: 'high', permission: 'workspace-write' };
  assert.equal((await write('turn-options', options)).status, 200);
  const turn = mock.calls.find(call => call.method === 'turn/start');
  assert.equal(turn.params.model, 'mock-deep');
  assert.equal(turn.params.effort, 'high');
  assert.deepEqual(turn.params.sandboxPolicy, { type: 'workspaceWrite' });
  assert.equal(turn.params.approvalPolicy, 'on-request');
  assert.equal((await write('turn-options', { ...options, effort: 'medium' })).status, 409);
  mock.status('active');
  assert.equal((await post('threads/thread-1/messages', {
    text: 'follow-up', clientSubmissionId: 'no-settings-on-steer', expectedTurnId: 'sent-1', options,
  })).status, 400);
  assert.equal(mock.calls.filter(call => call.method === 'turn/steer').length, 0);
  mock.status('idle');
  assert.equal((await write('full-access', { permission: 'full-access' })).status, 200);
  const fullAccess = mock.calls.filter(call => call.method === 'turn/start').at(-1);
  assert.deepEqual(fullAccess.params.sandboxPolicy, { type: 'dangerFullAccess' });
  assert.equal(fullAccess.params.approvalPolicy, 'never');
  assert.equal((await write('reduced-access', { permission: 'read-only' })).status, 200);
  const reduced = mock.calls.filter(call => call.method === 'turn/start').at(-1);
  assert.deepEqual(reduced.params.sandboxPolicy, { type: 'readOnly' });
  assert.equal(reduced.params.approvalPolicy, 'never');
  const text = '  Android draft\n';
  assert.equal((await post('threads/thread-1/messages', { text, clientSubmissionId: 'android-send' })).status, 200);
  assert.equal(mock.calls.filter(call => call.method === 'turn/start').at(-1)?.params.input[0].text, text);
  const first = await post(`threads/${empty.thread.id}/messages`, { text: 'First message', clientSubmissionId: 'android-first-message' });
  assert.equal(first.status, 200);
  const firstTurn = mock.calls.filter(call => call.method === 'turn/start').at(-1);
  assert.equal(firstTurn.params.threadId, empty.thread.id);
  assert.equal(firstTurn.params.input[0].text, 'First message');
  assert.equal((await post('logout', {})).status, 200);
  assert.equal((await get('threads')).status, 401);

  const again = await fetch(app.origin + '/api/mobile/pair', {
    method: 'POST', headers, body: JSON.stringify({ code: access.pairingCode() }),
  });
  const otherToken = (await again.json() as { token: string }).token;
  access.pairingCode(true);
  assert.equal((await fetch(app.origin + '/api/mobile/threads', { headers: { ...headers, Authorization: 'Bearer ' + otherToken } })).status, 401);
});

test('native Codex goal lifecycle, skill selection, plan mode and command allowlist', async t => {
  const mock = await mockDaemon();
  const adapter = new DaemonAdapter(new Transport(mock.socket));
  const access = new AccessControl(mock.directory + '/access');
  const app = createApp(adapter, 44333, { access });
  await adapter.transport.connect();
  await new Promise<void>(resolve => app.server.listen(44333, '127.0.0.1', resolve));
  t.after(async () => { await app.close(); await mock.close(); });
  const { token } = access.pairDevice(access.issueMobilePairing().code);
  const url = app.origin + '/api/mobile/';
  const headers = { Authorization: 'Bearer ' + token, 'X-Pocket-Client': 'lunel-android' };
  const get = (path: string) => fetch(url + path, { headers });
  const post = (path: string, body: object) => fetch(url + path, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const command = (name: string, argument = '') => post('threads/thread-1/command', { command: name, argument });

  assert.equal((await fetch(url + 'skills', { headers: { 'X-Pocket-Client': 'lunel-android' } })).status, 401);
  assert.equal((await command('turn/start')).status, 400);
  assert.equal((await post('threads/missing/command', { command: 'goal' })).status, 404);
  assert.deepEqual(await (await command('goal')).json(), { goal: null });
  assert.equal((await (await command('goal', 'Check project correctness')).json()).goal.status, 'active');
  assert.equal((await (await command('goal', 'pause')).json()).goal.status, 'paused');
  assert.equal((await (await command('goal', 'resume')).json()).goal.status, 'active');
  assert.deepEqual(await (await command('goal', 'clear')).json(), { cleared: true });

  const { skills } = await (await get('skills?threadId=thread-1')).json();
  assert.deepEqual(skills.map((row: { name: string }) => row.name), ['repo-skill']);
  const { name, path } = skills[0];
  const valid = { text: '$repo-skill Check the project', clientSubmissionId: 'skill-send',
    skills: [{ name, path }], options: { mode: 'plan' } };
  const invalid = { ...valid, clientSubmissionId: 'invalid-skill', skills: [{ name, path: '/arbitrary/SKILL.md' }] };
  assert.equal((await post('threads/thread-1/messages', invalid)).status, 400);
  assert.equal((await post('threads/thread-1/messages', valid)).status, 200);
  assert.equal((await post('threads/thread-1/messages', valid)).status, 200);
  const turns = mock.calls.filter(call => call.method === 'turn/start');
  assert.equal(turns.length, 1);
  assert.deepEqual(turns[0].params.input[1], { type: 'skill', name, path });
  assert.equal(turns[0].params.collaborationMode.mode, 'plan');
  assert.equal((await command('compact')).status, 200);
  assert.equal((await command('review', 'Review test coverage')).status, 200);
  assert.ok(mock.calls.some(call => call.method === 'review/start' && call.params.target.instructions === 'Review test coverage'));
});
