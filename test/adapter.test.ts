import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setImmediate as nextTick, setTimeout as delay } from 'node:timers/promises';
import { mockDaemon } from './mock.js';
import { Transport } from '../src/daemon/transport.js';
import { DaemonAdapter } from '../src/daemon/adapter.js';

async function setup(t: any, timeout = 200) {
  const mock = await mockDaemon(); const transport = new Transport(mock.socket, timeout); const adapter = new DaemonAdapter(transport);
  t.after(async () => { adapter.close(); await mock.close(); });
  await transport.connect(); return { mock, transport, adapter };
}
test('explicit loaded attach is shared; history is bounded; browser release never unloads', async t => {
  const { adapter, mock } = await setup(t);
  const releases = await Promise.all([adapter.acquire('thread-1'), adapter.acquire('thread-1')]);
  assert.equal(mock.calls.filter(c => c.method === 'thread/resume').length, 1);
  assert.deepEqual(mock.calls.find(c => c.method === 'thread/resume').params, { threadId: 'thread-1', excludeTurns: true });
  const page = await adapter.history('thread-1'); assert.equal(page.data[0].item.id, 'user-1');
  assert.equal((await adapter.history('thread-1', page.nextCursor!)).data[0].item.id, 'old');
  assert.equal(mock.calls.find(c => c.method === 'thread/items/list').params.limit, 50);
  releases.forEach(release => { release(); release(); });
  assert.equal(mock.calls.some(c => /unsubscribe|interrupt|archive/.test(c.method)), false);
  await assert.rejects(adapter.attach('unloaded'), /already loaded/);
  assert.equal(mock.calls.filter(c => c.method === 'thread/resume').length, 1);
});
const compactFailure = 'Error running remote compact task: stream disconnected before completion: SOCKS5 upstream closed before response headers';

const socksFailure = { message: 'stream disconnected before completion: Upstream stream terminated unexpectedly: SOCKS5 socket ended before the expected bytes arrived' };
const rateLimitFailure = { message: 'HTTP 429: too many requests', codexErrorInfo: 'rateLimitExceeded' };

async function setupRetry(t: TestContext, timeout?: number) {
  const { adapter, mock } = await setup(t, timeout);
  const id = 'thread-1';
  const turn = { id: 'original-turn', status: 'inProgress' };
  mock.status('active');
  mock.historyFixture({ turns: [turn], entries: [] });
  await adapter.attach(id);
  const notify = async (method: string, params: object) => {
    const observed = once(adapter, 'event');
    mock.notice({ method, params: { threadId: id, ...params } });
    await observed;
  };
  const writes = () => mock.calls.filter(call => ['turn/start', 'turn/steer'].includes(call.method));
  const finish = async (error: { message: string; codexErrorInfo?: string } = socksFailure) => {
    const failed = { ...turn, status: 'failed', error };
    mock.status('systemError');
    mock.historyFixture({ turns: [failed], entries: [] });
    await notify('turn/completed', { turn: failed });
    return failed;
  };
  const waitFor = async (predicate: () => boolean) => {
    for (let i = 0; i < 80 && !predicate(); i++) await delay(10);
    assert.ok(predicate(), 'expected daemon activity did not occur');
  };
  return { adapter, mock, id, turn, notify, writes, finish, waitFor };
}

test('429 retry progress is visible even with continuous mode off and clears on recovery', async t => {
  const { adapter, id, turn, notify, writes, mock } = await setupRetry(t);
  const begin = Date.now();
  await notify('error', { turnId: turn.id, error: { message: 'HTTP 429: retrying in 217s (attempt 1/4)' }, willRetry: true });
  const page = await adapter.history(id);
  const retry = page.activeRateLimitRetry;
  assert.equal(page.continuousMode, false);
  assert.ok(retry?.retryAtMs && retry.retryAtMs >= begin + 217_000 && retry.retryAtMs <= Date.now() + 217_000);
  assert.deepEqual({ ...retry, retryAtMs: undefined }, { turnId: turn.id, phase: 'attempt', attempt: 1, maxAttempts: 4, retryAtMs: undefined });
  assert.deepEqual(page.data, []);
  await adapter.setContinuousMode(id, true, () => true);
  await notify('error', { turnId: turn.id, error: { message: 'HTTP 429: cooldown 120s (cycle 1/2)' }, willRetry: true });
  assert.equal((await adapter.history(id)).activeRateLimitRetry?.phase, 'cooldown');
  assert.equal(writes().length, 0);
  await notify('item/agentMessage/delta', { turnId: turn.id, itemId: 'reply', delta: 'Recovered' });
  assert.equal((await adapter.history(id)).activeRateLimitRetry, undefined);
  const completed = { ...turn, status: 'completed' };
  mock.status('idle');
  mock.historyFixture({ turns: [completed], entries: [] });
  await notify('turn/completed', { turn: completed });
  await nextTick();
  assert.equal(writes().length, 0);
});

for (const [label, error] of [['SOCKS5', socksFailure], ['429', rateLimitFailure]] as const) {
  test(`continuous mode sends one literal retry after a final ${label} failure`, async t => {
    const { adapter, id, turn, notify, writes, finish, waitFor } = await setupRetry(t);
    await adapter.setContinuousMode(id, true, () => true);
    await notify('error', { turnId: turn.id, error, willRetry: false });
    await nextTick();
    assert.equal(writes().length, 0, 'an error alone does not finish the turn');
    const failed = await finish(error);
    await notify('turn/completed', { turn: failed });
    await waitFor(() => writes().length > 0);
    assert.equal(writes().length, 1);
    assert.equal(writes()[0].method, 'turn/start');
    assert.equal(writes()[0].params.threadId, id);
    assert.deepEqual(writes()[0].params.input, [{ type: 'text', text: 'retry', text_elements: [] }]);
  });
}

test('continuous mode waits for delayed history after a failed completion', async t => {
  const { adapter, mock, id, turn, notify, writes, waitFor } = await setupRetry(t);
  await adapter.setContinuousMode(id, true, () => true);
  const failed = { ...turn, status: 'failed', error: socksFailure };
  const older = { id: 'preceding-turn', status: 'completed' };
  const reads = () => mock.calls.filter(call => call.method === 'thread/turns/list').length;
  const previous = reads();
  mock.failTurnHistoryReads(1);
  mock.historyFixture({ turns: [older], entries: [] });
  await notify('turn/completed', { turn: failed });
  await waitFor(() => reads() >= previous + 2);
  mock.status('systemError');
  mock.historyFixture({ turns: [{ ...turn, status: 'interrupted' }, older], entries: [] });
  await waitFor(() => reads() >= previous + 3);
  assert.equal(writes().length, 0);
  mock.historyFixture({ turns: [failed, older], entries: [] });
  await waitFor(() => writes().length === 1);
  assert.equal(writes()[0].method, 'turn/start');
  assert.equal(writes()[0].params.input[0].text, 'retry');
});

test('two successive failures each get one retry even if a completion notice is missing', async t => {
  const { adapter, mock, id, notify, writes, waitFor } = await setupRetry(t);
  mock.status('idle');
  mock.historyFixture({ turns: [], entries: [] });
  mock.turnMode('hold');
  await adapter.setContinuousMode(id, true, () => true);
  const first = await adapter.send(id, 'first input', 'first-input');
  assert.equal(first.state, 'accepted');
  await notify('error', { turnId: first.turnId, error: socksFailure, willRetry: false });
  assert.equal(writes().length, 1);
  const failed = { id: first.turnId!, status: 'failed', error: socksFailure };
  mock.status('systemError');
  mock.historyFixture({ turns: [failed], entries: [] });
  await waitFor(() => adapter.outstanding().some(record => record.turnId === 'sent-2' && record.state === 'accepted'));
  await notify('turn/completed', { turn: failed }); // Delayed duplicate after a new turn has started.
  const second = { id: 'sent-2', status: 'failed', error: rateLimitFailure };
  await notify('error', { turnId: second.id, error: rateLimitFailure, willRetry: true });
  assert.equal(writes().length, 2);
  mock.status('systemError');
  mock.historyFixture({ turns: [second, failed], entries: [] });
  await notify('turn/completed', { turn: second });
  await waitFor(() => writes().length === 3);
  assert.deepEqual(writes().map(call => [call.method, call.params.threadId, call.params.input[0].text]), [
    ['turn/start', id, 'first input'], ['turn/start', id, 'retry'], ['turn/start', id, 'retry'],
  ]);
});

test('continuous mode suppresses automatic writes when the user or a newer turn takes over', async t => {
  for (const reason of ['disabled', 'unpaired', 'stopped', 'newer turn', 'pending question', 'non-retryable', 'unknown previous write']) {
    await t.test(reason, async t => {
      const { adapter, mock, id, turn, notify, writes, finish } = await setupRetry(t, reason === 'unknown previous write' ? 100 : undefined);
      let paired = true;
      let writeCount = 0;
      if (reason === 'unknown previous write') {
        // Simulate an earlier manual write whose acceptance could not be verified.
        mock.status('idle');
        mock.historyFixture({ turns: [], entries: [] });
        mock.turnMode('timeout-unobserved');
        assert.equal((await adapter.send(id, 'previous input', 'previous-input')).state, 'outcome-unknown');
        writeCount = 1;
      }
      await adapter.setContinuousMode(id, true, () => paired);
      if (reason === 'disabled') await adapter.setContinuousMode(id, false, () => paired);
      if (reason === 'unpaired') paired = false;
      if (reason === 'stopped') await adapter.interrupt(id, turn.id);
      if (reason === 'newer turn') {
        const newer = { id: 'newer-turn', status: 'inProgress' };
        mock.status('idle');
        mock.historyFixture({ turns: [{ ...newer, status: 'completed' }, { ...turn, status: 'failed' }], entries: [] });
        // No start notice yet: the latest persisted header must still win.
        await notify('turn/completed', { turn: { ...turn, status: 'failed', error: socksFailure } });
      } else if (reason === 'pending question') {
        const failed = { ...turn, status: 'failed', error: socksFailure };
        mock.status('systemError');
        mock.historyFixture({ turns: [failed], entries: [{ turnId: turn.id, item: { id: 'question', type: 'agentMessage', delivery: 'async', questions: [{ title: 'What next?' }] } }] });
        await notify('turn/completed', { turn: failed });
      } else await finish(reason === 'non-retryable' ? { message: 'Unauthorized', codexErrorInfo: 'unauthorized' } : undefined);
      await nextTick();
      // Allow the scheduled retry to perform its daemon reads before checking.
      await adapter.history(id);
      assert.equal(writes().length, writeCount);
    });
  }
});

test('an automatic retry with unknown outcome disables the mode and is not replayed', async t => {
  const { adapter, mock, id, notify, writes, finish, waitFor } = await setupRetry(t, 100);
  await adapter.setContinuousMode(id, true, () => true);
  mock.turnMode('timeout-unobserved');
  const failed = await finish();
  await waitFor(() => adapter.outstanding().some(record => record.state === 'outcome-unknown'));
  await notify('turn/completed', { turn: failed });
  const pending = adapter.outstanding()[0];
  assert.equal((await adapter.submission(pending.id)).state, 'outcome-unknown');
  assert.equal((await adapter.history(id)).continuousMode, false);
  assert.equal(writes().length, 1);
});

test('compaction stays active during retries and a final error is visible before history commits', async t => {
  const { adapter, mock } = await setup(t);
  const id = 'thread-1';
  const running = { id: 'compact-turn', status: 'inProgress' };
  const completed = { id: 'recovery-turn', status: 'completed' };
  const error = { message: compactFailure };
  const failed = { ...running, status: 'failed', error };
  const failureEntry = { turnId: running.id, item: { id: 'pocket:turn-failure', type: 'turnFailure', status: 'failed', text: compactFailure } };
  mock.status('active');
  mock.historyFixture({ turns: [running], entries: [] });
  await adapter.attach(id);
  const notify = async (method: string, params: object) => {
    const observed = once(adapter, 'event');
    mock.notice({ method, params: { threadId: id, ...params } });
    await observed;
  };
  await notify('item/started', { turnId: running.id, item: { id: 'compaction', type: 'contextCompaction' }, startedAtMs: 100 });
  const compacting = await adapter.history(id);
  assert.deepEqual(compacting.activeCompaction, { turnId: running.id, itemId: 'compaction', startedAtMs: 100 });
  assert.deepEqual(compacting.data, []);
  await notify('error', { turnId: running.id, error, willRetry: true });
  assert.ok((await adapter.history(id)).activeCompaction);
  assert.equal((await adapter.list()).find(thread => thread.id === id)?.latestTurn?.status, 'inProgress');

  await notify('error', { turnId: running.id, error, willRetry: false });
  const finished = await adapter.history(id);
  assert.equal(finished.activeCompaction, undefined);
  assert.deepEqual(finished.data, [failureEntry]);
  assert.equal((await adapter.list()).find(thread => thread.id === id)?.latestTurn?.status, 'failed');
  assert.equal((await adapter.saved()).data.find(thread => thread.id === id)?.latestTurn?.status, 'failed');

  await notify('turn/completed', { turn: { ...failed, error: undefined } });
  assert.deepEqual((await adapter.history(id)).data, [failureEntry]);
  const reply = { turnId: completed.id, item: { id: 'reply', type: 'agentMessage', text: 'Recovered' } };
  mock.historyFixture({ turns: [completed, failed], entries: [reply] });
  await notify('turn/completed', { turn: completed });
  assert.equal((await adapter.list()).find(thread => thread.id === id)?.latestTurn?.status, 'completed');
  assert.deepEqual((await adapter.history(id)).data, [failureEntry, reply]);
});

test('a desktop interruption appears before commit and survives the start of another turn', async t => {
  const { adapter, mock } = await setup(t);
  const id = 'thread-1';
  const running = { id: 'desktop-turn', status: 'inProgress' };
  const next = { id: 'next-turn', status: 'inProgress' };
  const stopped = { ...running, status: 'interrupted' };
  const marker = { turnId: stopped.id, item: { id: 'pocket:turn-stopped', type: 'turnStopped', status: 'interrupted' } };
  mock.status('active');
  mock.historyFixture({ turns: [running], entries: [] });
  await adapter.interrupt(id, running.id);
  const accepted = await adapter.history(id);
  assert.equal(accepted.thread.latestTurn?.status, 'inProgress');
  assert.deepEqual(accepted.data, []);
  const completed = once(adapter, 'event');
  mock.notice({ method: 'turn/completed', params: { threadId: id, turn: stopped } });
  await completed;
  assert.deepEqual((await adapter.history(id)).data, [marker]);
  assert.equal((await adapter.read(id)).latestTurn?.status, 'interrupted');

  mock.historyFixture({ turns: [next, running], entries: [] });
  const started = once(adapter, 'event');
  mock.notice({ method: 'turn/started', params: { threadId: id, turn: next } });
  await started;
  await assert.rejects(adapter.interrupt(id, running.id), { code: 'conflict' });
  assert.equal(mock.calls.filter(call => call.method === 'turn/interrupt').length, 1);
  const continued = await adapter.history(id);
  assert.deepEqual(continued.thread.latestTurn, next);
  assert.deepEqual(continued.data, [marker]);
  mock.historyFixture({ turns: [next, stopped], entries: [] });
  mock.disconnect();
  const reconnected = new DaemonAdapter(new Transport(mock.socket));
  t.after(() => reconnected.close());
  await reconnected.transport.connect();
  assert.deepEqual((await reconnected.history(id)).data, [marker]);
});

test('reopening and paging stored history keeps outcomes in order, even for empty and split turns', async t => {
  const { adapter, mock } = await setup(t);
  const id = 'thread-1';
  const failure = (id: string, message: string) => ({ id, status: 'failed', error: { message } });
  const entry = (turnId: string, id: string) => ({ turnId, item: { id, type: 'agentMessage', text: id } });
  const oldest = entry('oldest', 'first-reply');
  const empty = failure('empty', '  a stored failure with no items\n' + 'x'.repeat(2200) + '\n');
  const split = failure('split', compactFailure);
  const stopped = { id: 'stopped', status: 'interrupted' };
  const stopEntry = { turnId: stopped.id, item: { id: 'pocket:turn-stopped', type: 'turnStopped', status: 'interrupted' } };
  const splitItems = Array.from({ length: 60 }, (_, i) => entry(split.id, 'split-' + i));
  const recent = entry('recent', 'last-reply');
  const headerOnly = Array.from({ length: 105 }, (_, i) => ({ id: 'completed-' + i, status: 'completed' }));
  mock.historyFixture({
    entries: [oldest, ...splitItems, recent],
    turns: [{ id: recent.turnId, status: 'completed' }, empty, ...headerOnly, split, stopped, { id: oldest.turnId, status: 'completed' }],
  });
  const head = await adapter.history(id);
  assert.equal(head.thread.latestTurn?.id, recent.turnId);
  assert.ok(head.nextCursor?.startsWith('pocket:'));
  assert.deepEqual(head.data.slice(-3).map(e => [e.turnId, e.item.text]), [[split.id, compactFailure], [empty.id, empty.error.message], [recent.turnId, recent.item.text]]);
  const older = await adapter.history(id, head.nextCursor!);
  assert.equal(older.nextCursor, null);
  assert.deepEqual(older.data, [oldest, stopEntry, ...splitItems.slice(0, 11)]);
  const [itemsCursor, boundary] = JSON.parse(Buffer.from(head.nextCursor!.slice(7), 'base64url').toString('utf8'));
  const staleCheckpoint = 'pocket:' + Buffer.from(JSON.stringify([itemsCursor, boundary, '9999'])).toString('base64url');
  assert.deepEqual((await adapter.history(id, staleCheckpoint)).data, older.data);
  const legacy = await adapter.history(id, '50');
  assert.equal(legacy.data.filter(e => e.item.type === 'turnFailure').length, 1);
  assert.equal(legacy.data.at(-1)?.item.text, compactFailure);
  const reopened = new DaemonAdapter(new Transport(mock.socket));
  t.after(() => reopened.close());
  await reopened.transport.connect();
  assert.deepEqual((await reopened.history(id)).data, head.data);
});

test('generated-image history larger than 2 MiB loads without dropping concurrent reads or leaking embedded bytes', async t => {
  const { adapter, transport, mock } = await setup(t, 1000);
  mock.entries([
    { turnId: 'image-turn', item: { id: 'image-result', type: 'imageGeneration', status: 'completed', result: 'A'.repeat(4 * 1024 * 1024) } } as any,
    { turnId: 'image-turn', item: { id: 'image-reply', type: 'agentMessage', text: '  Your image is ready.\n' } },
  ]);
  const [page, list] = await Promise.all([adapter.history('thread-1'), adapter.list()]);
  assert.equal(transport.state, 'connected'); assert.ok(list.length);
  assert.equal(page.data.length, 2);
  assert.deepEqual(page.data[0].item, { id: 'image-result', type: 'imageGeneration', status: 'completed' });
  assert.equal(page.data[1].item.text, '  Your image is ready.\n');
  assert.ok(Buffer.byteLength(JSON.stringify(page)) < 10_000);
  assert.equal((await adapter.history('thread-1', 'older')).data[0].item.id, 'old');
  mock.disconnect(); await new Promise(resolve => setTimeout(resolve, 10));
  await transport.connect();
  assert.equal((await adapter.history('thread-1')).data.length, 2);
  assert.equal(transport.state, 'connected');
  assert.equal(mock.calls.some(c => /^turn\/(start|steer)$/.test(c.method)), false);
});
test('oversized responses remain bounded and uncertain writes are never treated as retryable reads', async t => {
  const mock = await mockDaemon();
  const transport = new Transport(mock.socket, 1000, 64 * 1024);
  t.after(async () => { transport.close(); await mock.close(); });
  await transport.connect();
  mock.entries([{ turnId: 'large-turn', item: { id: 'large-item', type: 'agentMessage', text: 'x'.repeat(128 * 1024) } }]);
  await assert.rejects(transport.request('thread/items/list', { threadId: 'thread-1' }), { code: 'size' });
  assert.equal(transport.state, 'offline');
  await transport.connect(); mock.hold(true);
  const pending = transport.request('test-write', {}, true);
  const rejected = assert.rejects(pending, { code: 'outcome-unknown' });
  mock.notice({ method: 'large-notice', params: { data: 'x'.repeat(128 * 1024) } });
  await rejected;
  mock.hold(false); mock.entries([]); await transport.connect();
  assert.ok((await transport.request('thread/loaded/list')).data.length);
});
test('exact text, same-ID deduplication, conflicting reuse and concurrent submissions', async t => {
  const { adapter, mock } = await setup(t);
  mock.turnMode('hold');
  const text = '  exact\n🙂 café\ntext  ';
  const first = adapter.send('thread-1', text, 'id-1');
  await assert.rejects(adapter.send('thread-1', 'other', 'id-2'), { code: 'busy' });
  const result = await first; assert.equal(result.state, 'accepted');
  assert.equal((await adapter.send('thread-1', text, 'id-1')).turnId, result.turnId);
  await assert.rejects(adapter.send('thread-1', 'changed', 'id-1'), { code: 'conflict' });
  const calls = mock.calls.filter(c => c.method === 'turn/start'); assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].params, { threadId: 'thread-1', clientUserMessageId: 'id-1', input: [{ type: 'text', text, text_elements: [] }] });
  await assert.rejects(adapter.send('unloaded', 'text', 'id-3'), /already loaded/);
});
test('busy precheck and daemon race rejection never queue, retry or override policy', async t => {
  const { adapter, mock } = await setup(t);
  mock.status('active'); await assert.rejects(adapter.send('thread-1', 'text', 'busy-1'), { code: 'busy' });
  assert.equal(mock.calls.some(c => c.method === 'turn/start'), false);
  mock.status('idle'); mock.turnMode('reject');
  const result = await adapter.send('thread-1', 'text', 'race-1'); assert.equal(result.state, 'failed');
  assert.match(result.message!, /Competing/); assert.equal(mock.calls.filter(c => c.method === 'turn/start').length, 1);
});
test('timeout after acceptance is unknown, blocks new sends and reconciles by client ID without resend', async t => {
  const { adapter, mock } = await setup(t, 40); mock.turnMode('timeout');
  const result = await adapter.send('thread-1', 'same text', 'unknown-1'); assert.equal(result.state, 'outcome-unknown');
  await assert.rejects(adapter.send('thread-1', 'next', 'unknown-2'), { code: 'busy' });
  assert.equal((await adapter.send('thread-1', 'same text', 'unknown-1')).state, 'outcome-unknown');
  const recovered = await adapter.submission('unknown-1'); assert.equal(recovered.state, 'completed'); assert.equal(recovered.turnId, 'sent-1');
  assert.equal(mock.calls.filter(c => c.method === 'turn/start').length, 1);
});
test('disconnected write reconciles after reconnect; absent client ID remains unknown', async t => {
  const { adapter, transport, mock } = await setup(t, 60); mock.turnMode('disconnect');
  assert.equal((await adapter.send('thread-1', 'text', 'drop-1')).state, 'outcome-unknown');
  await transport.connect(); assert.equal((await adapter.submission('drop-1')).state, 'completed');
  mock.turnMode('timeout'); assert.equal((await adapter.send('thread-1', 'same text', 'missing-1')).state, 'outcome-unknown');
  mock.entries([{ turnId: 'someone-else', item: { id: 'different', type: 'userMessage', content: [{ type: 'text', text: 'same text' }] } }]);
  assert.equal((await adapter.submission('missing-1')).state, 'outcome-unknown');
});
test('interactive requests are visible, unresolved and never answered; resolved notices clear block', async t => {
  const { adapter, mock } = await setup(t);
  let notice = once(adapter, 'event');
  mock.notice({ id: 'approval-1', method: 'item/commandExecution/requestApproval', params: { threadId: 'thread-1' } });
  assert.equal((await notice)[0].requestId, 'approval-1');
  assert.equal((await adapter.history('thread-1')).blocked, true); assert.equal(mock.replies.length, 0);
  notice = once(adapter, 'event'); mock.notice({ method: 'serverRequest/resolved', params: { threadId: 'thread-1', requestId: 'approval-1' } }); await notice;
  assert.equal((await adapter.history('thread-1')).blocked, false);
});
test('timeouts, disconnects, obsolete connections, inflight limits and reconnect', async t => {
  const { transport, adapter, mock } = await setup(t, 40);
  mock.hold(true);
  await assert.rejects(transport.request('test-write', {}, true), { code: 'outcome-unknown' });
  const pending = transport.request('test-write', {}, true); const rejected = assert.rejects(pending, { code: 'outcome-unknown' }); mock.disconnect(); await rejected;
  assert.equal(transport.state, 'offline');
  mock.hold(false); await transport.connect(); await adapter.attach('thread-1'); assert.equal(transport.state, 'connected');
  mock.hold(true);
  const requests = Array.from({ length: 32 }, () => transport.request('read').catch(e => e.code));
  await assert.rejects(transport.request('overflow'), { code: 'capacity' });
  transport.close(); assert.ok((await Promise.all(requests)).every(code => code === 'offline'));
});
test('incompatibility and absent socket are explicit without fallback', async t => {
  const mock = await mockDaemon(); mock.incompatible(); const transport = new Transport(mock.socket, 50);
  t.after(async () => { transport.close(); await mock.close(); });
  await assert.rejects(transport.connect()); assert.equal(transport.state, 'incompatible');
  const absent = new Transport('/nonexistent/pocket.sock', 50); await assert.rejects(absent.connect()); assert.equal(absent.state, 'offline'); absent.close();
});
test('malformed JSON closes only the owned connection', async t => {
  const { transport, mock } = await setup(t);
  const closed = once(transport, 'state'); for (const ws of mock.clients) ws.send('invalid'); await closed;
  assert.equal(transport.state, 'offline');
});

test('picker omits blank session shells and orders by conversation recency rather than metadata updates', async t => {
  const { adapter, mock } = await setup(t);
  mock.metadata('thread-1', { name: null, preview: '', updatedAt: 9999, recencyAt: 9999 });
  mock.metadata('thread-2', { name: 'Real conversation', preview: 'message', updatedAt: 100, recencyAt: 10 });
  assert.deepEqual((await adapter.list()).map(t => t.id), ['thread-2']);
  mock.metadata('thread-1', { name: null, preview: 'A conversation without a saved title', updatedAt: 9999, recencyAt: 1 });
  const threads = await adapter.list();
  assert.deepEqual(threads.map(t => t.id), ['thread-2', 'thread-1']);
  assert.equal(threads[1].preview, 'A conversation without a saved title');
  assert.equal(mock.calls.some(c => c.method === 'thread/resume' || c.method === 'turn/start'), false);
});

test('completion indicators use one bounded turn header without loading transcript items', async t => {
  const { adapter, mock } = await setup(t);
  const thread = await adapter.read('thread-1');
  assert.deepEqual(thread.latestTurn, { id: 'sent-0', status: 'completed' });
  const request = mock.calls.find(call => call.method === 'thread/turns/list');
  assert.deepEqual(request.params, { threadId: 'thread-1', limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' });
  assert.equal(mock.calls.some(call => ['thread/resume', 'thread/items/list', 'turn/start'].includes(call.method)), false);
});

function asyncQuestion(turnId = 'sent-0', itemId = 'question-1') {
  return { turnId, item: { id: itemId, type: 'agentMessage', delivery: 'async', questions: [{ title: 'Which color?', options: ['Blue', 'Green'] }], text: 'Which color?' } };
}
test('active async question replies steer the exact turn, deduplicate and reject stale/ordinary/blocked sends', async t => {
  const { adapter, mock } = await setup(t);
  mock.turnMode('hold'); mock.status('active'); mock.entries([asyncQuestion()]);
  const question = { itemId: 'question-1', turnId: 'sent-0' };
  assert.deepEqual((await adapter.history('thread-1')).question, question);
  await assert.rejects(adapter.send('thread-1', 'ordinary', 'ordinary-1'), { code: 'busy' });
  const exact = '  Green\nplease  ';
  const result = await adapter.send('thread-1', exact, 'reply-1', [], question);
  assert.equal(result.state, 'accepted'); assert.equal(result.turnId, 'sent-0');
  assert.equal((await adapter.send('thread-1', exact, 'reply-1', [], question)).state, 'accepted');
  assert.equal(mock.calls.filter(c => c.method === 'turn/steer').length, 1);
  assert.deepEqual(mock.calls.find(c => c.method === 'turn/steer').params, { threadId: 'thread-1', clientUserMessageId: 'reply-1', expectedTurnId: 'sent-0', input: [{ type: 'text', text: exact, text_elements: [] }] });
  assert.equal((await adapter.history('thread-1')).question, null);
  await assert.rejects(adapter.send('thread-1', 'again', 'reply-2', [], question), { code: 'conflict' });
  // Even if history is momentarily stale, claims cannot be cleared by a rejected duplicate.
  mock.entries([asyncQuestion()]);
  await assert.rejects(adapter.send('thread-1', 'again', 'reply-3', [], question), { code: 'conflict' });
  await assert.rejects(adapter.send('thread-1', 'again', 'reply-4', [], question), { code: 'conflict' });
  mock.entries([asyncQuestion('other-turn', 'question-2')]);
  await assert.rejects(adapter.send('thread-1', 'old', 'reply-5', [], { itemId: 'question-2', turnId: 'other-turn' }), { code: 'busy' });
  mock.notice({ id: 'approval-1', method: 'item/commandExecution/requestApproval', params: { threadId: 'thread-1' } });
  await new Promise(resolve => setTimeout(resolve, 10));
  await assert.rejects(adapter.send('thread-1', 'approve', 'reply-6', [], { itemId: 'question-2', turnId: 'other-turn' }), { code: 'busy' });
  assert.equal(mock.replies.length, 0); assert.equal(mock.calls.filter(c => c.method === 'turn/start').length, 0);
});
test('question replies work after Pocket starts work and ambiguous acceptance reconciles without retry', async t => {
  const { adapter, mock } = await setup(t, 40); mock.turnMode('hold');
  const original = await adapter.send('thread-1', 'Start', 'initial-question');
  const question = { itemId: 'question-1', turnId: original.turnId! };
  mock.entries([asyncQuestion(original.turnId!)]); mock.turnMode('timeout');
  const reply = await adapter.send('thread-1', 'Blue', 'unknown-reply', [], question);
  assert.equal(reply.state, 'outcome-unknown');
  await assert.rejects(adapter.send('thread-1', 'again', 'other-reply', [], question), { code: 'busy' });
  assert.equal((await adapter.submission('unknown-reply')).state, 'accepted');
  assert.equal(mock.calls.filter(c => c.method === 'turn/steer').length, 1);
});
test('idle pending question replies use a normal new turn and history cannot reopen answered questions', async t => {
  const { adapter, mock } = await setup(t); mock.entries([asyncQuestion()]);
  const question = (await adapter.history('thread-1')).question!;
  const result = await adapter.send('thread-1', 'Green', 'idle-reply', [], question);
  assert.equal(result.state, 'completed');
  assert.equal(mock.calls.filter(c => c.method === 'turn/steer').length, 0);
  assert.equal((await adapter.history('thread-1')).question, null);
});

test('explicit active follow-ups preserve text/images and deduplicate while allowing subsequent same-turn messages', async t => {
  const { adapter, mock } = await setup(t); mock.turnMode('hold');
  const original = await adapter.send('thread-1', 'Start work', 'follow-initial');
  const text = '  One more thing\nkeep exact text  ';
  const reply = await adapter.send('thread-1', text, 'follow-one', ['/scratch/image.png'], undefined, original.turnId);
  assert.equal(reply.state, 'accepted'); assert.equal(reply.turnId, original.turnId);
  await adapter.send('thread-1', text, 'follow-one', ['/scratch/image.png'], undefined, original.turnId);
  await assert.rejects(adapter.send('thread-1', text, 'follow-one', ['/scratch/image.png'], undefined, 'different'), { code: 'conflict' });
  assert.deepEqual(mock.calls.find(c => c.method === 'turn/steer').params, { threadId: 'thread-1', clientUserMessageId: 'follow-one', expectedTurnId: original.turnId, input: [{ type: 'text', text, text_elements: [] }, { type: 'localImage', path: '/scratch/image.png' }] });
  await adapter.send('thread-1', 'Another follow-up', 'follow-two', [], undefined, original.turnId);
  assert.equal(mock.calls.filter(c => c.method === 'turn/steer').length, 2);
  assert.equal(mock.calls.filter(c => c.method === 'turn/start').length, 1);
});
test('stale, ended, blocked and raced follow-ups never become new turns', async t => {
  const { adapter, mock } = await setup(t); mock.status('active'); mock.turnMode('hold');
  await assert.rejects(adapter.send('thread-1', 'Old target', 'follow-stale', [], undefined, 'old-turn'), { code: 'conflict' });
  mock.status('idle');
  await assert.rejects(adapter.send('thread-1', 'Ended', 'follow-ended', [], undefined, 'sent-0'), { code: 'conflict' });
  mock.status('active'); mock.turnMode('reject');
  const raced = await adapter.send('thread-1', 'Race', 'follow-raced', [], undefined, 'sent-0');
  assert.equal(raced.state, 'failed'); assert.match(raced.message!, /Active turn changed/);
  mock.notice({ id: 'follow-approval', method: 'item/commandExecution/requestApproval', params: { threadId: 'thread-1' } });
  await new Promise(resolve => setTimeout(resolve, 10));
  await assert.rejects(adapter.send('thread-1', 'Blocked', 'follow-blocked', [], undefined, 'sent-0'), { code: 'busy' });
  assert.equal(mock.calls.filter(c => c.method === 'turn/start').length, 0); assert.equal(mock.replies.length, 0);
});
test('ambiguous follow-up blocks further writes and recovers by client ID without retry', async t => {
  const { adapter, mock } = await setup(t, 40); mock.status('active'); mock.turnMode('timeout');
  const result = await adapter.send('thread-1', 'Follow-up', 'follow-unknown', [], undefined, 'sent-0');
  assert.equal(result.state, 'outcome-unknown');
  await assert.rejects(adapter.send('thread-1', 'More', 'follow-more', [], undefined, 'sent-0'), { code: 'busy' });
  assert.equal((await adapter.submission('follow-unknown')).state, 'accepted');
  assert.equal(mock.calls.filter(c => c.method === 'turn/steer').length, 1);
});

test('systemError permits an explicit new turn but preserves pending and active-turn guards', async t => {
  const { adapter, mock } = await setup(t);
  mock.status('systemError');
  assert.equal((await adapter.read('thread-1')).latestTurn?.error, 'Synthetic turn failure');
  const result = await adapter.send('thread-1', 'Explicit recovery message', 'recover-error');
  assert.ok(result.turnId);
  assert.equal(mock.calls.filter(c => c.method === 'turn/start').length, 1);
  mock.status('notLoaded');
  await assert.rejects(adapter.send('thread-2', 'blocked', 'unknown-status'), { code: 'busy' });
  mock.status('systemError'); mock.turnMode('timeout');
  assert.equal((await adapter.send('thread-2', 'uncertain', 'recover-unknown')).state, 'outcome-unknown');
  await assert.rejects(adapter.send('thread-2', 'do not retry', 'recover-again'), { code: 'busy' });
});

test('a partially streamed desktop reply survives browser reattach and converges to one stored item', async t => {
  const { mock, adapter } = await setup(t);
  const threadId = 'thread-1', turnId = 'desktop-turn', itemId = 'desktop-reply';
  const release = await adapter.acquire(threadId);
  const notify = async (method: string, params: object) => {
    const received = once(adapter, 'event');
    mock.notice({ method, params: { threadId, turnId, ...params } });
    await received;
  };
  await notify('item/started', { item: { type: 'agentMessage', id: itemId, text: '' } });
  await notify('item/agentMessage/delta', { itemId, delta: 'One' });
  release();
  await notify('item/agentMessage/delta', { itemId, delta: ' two' });
  const releaseAgain = await adapter.acquire(threadId);
  const stored = (text: string) => ({ turnId, item: { type: 'agentMessage', id: itemId, text } });
  assert.deepEqual((await adapter.history(threadId)).data.at(-1), stored('One two'));
  mock.entries([stored('One')]);
  assert.deepEqual((await adapter.history(threadId)).data, [stored('One two')]);
  assert.deepEqual((await adapter.history(threadId, 'older')).data.map(entry => entry.item.id), ['old']);
  mock.entries([stored('One two three')]);
  await notify('item/completed', { item: stored('One two three').item });
  assert.deepEqual((await adapter.history(threadId)).data, [stored('One two three')]);
  releaseAgain();
});
