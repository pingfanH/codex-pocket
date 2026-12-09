import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import * as webPush from 'web-push';
import { Transport } from '../src/daemon/transport.js';
import { DaemonAdapter } from '../src/daemon/adapter.js';
import { AccessControl } from '../src/server/access.js';
import { createApp } from '../src/server/app.js';
import { PushNotifications } from '../src/server/push.js';
import { mockDaemon } from './mock.js';

test('paired device receives one generic notification for a followed turn, including after service restart', async t => {
  const mock = await mockDaemon();
  let adapter = new DaemonAdapter(new Transport(mock.socket));
  const access = new AccessControl(mock.directory + '/access');
  const delivered: string[] = [];
  const send: typeof webPush.sendNotification = async (_subscription, payload) => {
    delivered.push(String(payload));
    return { statusCode: 201, headers: {}, body: '' };
  };
  const port = 44329;
  const subject = 'mailto:test@example.com';
  let push = new PushNotifications(access, adapter, subject, send);
  let app = createApp(adapter, port, { access, push });
  const start = async () => {
    await new Promise<void>(resolve => app.server.listen(port, '127.0.0.1', resolve));
    await adapter.transport.connect();
  };
  await start();
  t.after(async () => { await app.close(); await mock.close(); });
  const headers = { Origin: app.origin, 'Content-Type': 'application/json', 'X-Pocket-Request': '1' };
  const post = (path: string, body: object, cookie?: string) => fetch(app.origin + path, {
    method: 'POST', headers: { ...headers, ...(cookie && { Cookie: cookie }) }, body: JSON.stringify(body),
  });
  const paired = await post('/api/pair', { code: access.pairingCode() });
  const cookie = paired.headers.get('set-cookie')!.split(';')[0];
  const subscription = { endpoint: 'https://fcm.googleapis.com/fcm/send/test-subscription', keys: {
    p256dh: webPush.generateVAPIDKeys().publicKey, auth: randomBytes(16).toString('base64url'),
  } };
  const enable = { enabled: true, subscription, threadId: 'thread-1' };
  assert.equal((await post('/api/notifications', enable)).status, 401);
  assert.equal((await post('/api/notifications', { ...enable, subscription: { ...subscription, endpoint: 'https://127.0.0.1/other' } }, cookie)).status, 400);
  const enabled = await post('/api/notifications', enable, cookie);
  assert.equal(enabled.status, 200);
  const previous = await enabled.json();
  await app.close();

  adapter = new DaemonAdapter(new Transport(mock.socket));
  push = new PushNotifications(access, adapter, subject, send);
  app = createApp(adapter, port, { access, push });
  await start();
  const state = await fetch(app.origin + '/api/notifications', { headers: { Cookie: cookie } });
  assert.deepEqual(await state.json(), previous);
  const finish = (threadId: string, id: string, status: string) => adapter.emit('event', {
    method: 'turn/completed', params: { threadId, turn: { id, status }, unrelatedTranscript: 'private text' },
  });
  finish('thread-2', 'other-turn', 'completed');
  finish('thread-1', 'stopped-turn', 'interrupted');
  finish('thread-1', 'test-turn', 'completed');
  finish('thread-1', 'test-turn', 'completed');
  assert.equal(delivered.length, 1);
  assert.deepEqual(JSON.parse(delivered[0]), { body: 'A Codex response finished.', tag: 'thread-1/test-turn' });
  assert.equal((await post('/api/logout', {}, cookie)).status, 200);
  finish('thread-1', 'next-turn', 'completed');
  assert.equal(delivered.length, 1);
});
