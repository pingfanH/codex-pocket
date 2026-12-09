import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AccessControl } from '../src/server/access.js';
import { createApp } from '../src/server/app.js';
import { DemoComputerControl, parseAudioNode } from '../src/server/computer-control.js';
import { DaemonAdapter } from '../src/daemon/adapter.js';
import { Transport } from '../src/daemon/transport.js';
import { mockDaemon } from './mock.js';

test('audio fallback chooses the matching PipeWire node when default aliases are absent', () => {
  const status = `Audio
 ├─ Devices:
 │      49. Audio Controller [alsa]
 │
 ├─ Sinks:
 │  *   37. Built-in output        [vol: 0.28 MUTED]
 │
 ├─ Sources:
 │      47. Built-in microphone    [vol: 1.00]
 │
 └─ Streams:

Video
 ├─ Sinks:
 │      99. Video output
`;
  assert.deepEqual(parseAudioNode(status, 'Source'), { id: 47, kind: 'Source' });
  assert.deepEqual(parseAudioNode(status, 'Sink'), { id: 37, kind: 'Sink' });
  assert.equal(parseAudioNode('Audio\n ├─ Sources:\n', 'Source'), undefined);
});

test('computer controls use Pocket auth and CSRF for web and bearer access for Android', async t => {
  const mock = await mockDaemon();
  const adapter = new DaemonAdapter(new Transport(mock.socket));
  await adapter.transport.connect();
  const access = new AccessControl(`${mock.directory}/access`);
  const app = createApp(adapter, 44362, { access, computerControl: new DemoComputerControl() });
  await new Promise<void>(resolve => app.server.listen(44362, '127.0.0.1', resolve));
  t.after(async () => { await app.close(); await mock.close(); });

  assert.equal((await fetch(app.origin + '/api/computer-control')).status, 401);
  const csrf = { Origin: app.origin, 'Content-Type': 'application/json', 'X-Pocket-Request': '1' };
  const paired = await fetch(app.origin + '/api/pair', {
    method: 'POST', headers: csrf, body: JSON.stringify({ code: access.pairingCode() }),
  });
  const cookie = paired.headers.get('set-cookie')!.split(';')[0];
  const web = (path: string, init: RequestInit = {}) => fetch(app.origin + path, {
    ...init, headers: { Cookie: cookie, ...init.headers },
  });

  assert.equal((await fetch(app.origin + '/api/computer-control', { headers: { Cookie: cookie, Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await web('/api/computer-control/settings/display', {
    method: 'PATCH', headers: { Origin: app.origin, 'Content-Type': 'application/json' }, body: '{"value":70}',
  })).status, 403);
  const snapshot = await web('/api/computer-control');
  assert.equal(snapshot.status, 200);
  assert.equal((await snapshot.json() as any).settings.display.value, 72);
  const changed = await web('/api/computer-control/settings/display', {
    method: 'PATCH', headers: csrf, body: '{"level":70}',
  });
  assert.equal(changed.status, 200);
  assert.deepEqual(await changed.json(), { setting: 'display', state: { available: true, device: 'External display', value: 70, min: 1, method: 'DDC/CI' } });
  assert.equal((await web('/api/computer-control/settings/display', {
    method: 'PATCH', headers: csrf, body: '{"level":0}',
  })).status, 400);
  assert.equal((await web('/api/computer-control/settings/unknown', {
    method: 'PATCH', headers: csrf, body: '{"value":1}',
  })).status, 404);
  assert.equal((await web('/api/computer-control/screen-off', {
    method: 'POST', headers: csrf, body: '{}',
  })).status, 200);

  const androidHeaders = { 'X-Pocket-Client': 'lunel-android', 'Content-Type': 'application/json' };
  const androidPair = await fetch(app.origin + '/api/mobile/pair', {
    method: 'POST', headers: androidHeaders, body: JSON.stringify({ code: access.pairingCode() }),
  });
  assert.equal(androidPair.status, 200);
  const { token } = await androidPair.json() as { token: string };
  const auth = { ...androidHeaders, Authorization: 'Bearer ' + token };
  const mobileSnapshot = await fetch(app.origin + '/api/mobile/computer-control', { headers: auth });
  assert.equal(mobileSnapshot.status, 200);
  const mobileChange = await fetch(app.origin + '/api/mobile/computer-control/settings/output', {
    method: 'POST', headers: auth, body: '{"muted":true}',
  });
  assert.equal(mobileChange.status, 200);
  assert.equal((await mobileChange.json() as any).state.muted, true);
});
