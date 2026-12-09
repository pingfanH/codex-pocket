import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { AccessControl } from '../src/server/access.js';
import { attachBrowserProxy } from '../src/server/browser-proxy.js';

test('Android browser reaches desktop localhost over HTTP and CONNECT only with a valid device token', { timeout: 8_000 }, async t => {
  const origin = createServer((req, res) => res.end('desktop ' + req.url));
  origin.listen(0, '127.0.0.1');
  await once(origin, 'listening');
  t.after(() => origin.close());
  const target = '127.0.0.1:' + (origin.address() as AddressInfo).port;

  const directory = await mkdtemp(join(tmpdir(), 'pocket-browser-test-'));
  const access = new AccessControl(directory);
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { token } = access.pairDevice(access.pairingCode());
  const pocket = createServer();
  pocket.listen(0, '127.0.0.1');
  await once(pocket, 'listening');
  const host = '127.0.0.1:' + (pocket.address() as AddressInfo).port;
  const closeProxy = attachBrowserProxy(pocket, access, host);
  t.after(() => { closeProxy(); pocket.close(); });

  const endpoint = 'ws://' + host + '/api/mobile/browser-tunnel';
  const mobile = { 'X-Pocket-Client': 'lunel-android' };
  const headers = { ...mobile, Authorization: 'Bearer ' + token };
  async function denied(headers: Record<string, string>, status: number) {
    const socket = new WebSocket(endpoint, { headers });
    await assert.rejects(once(socket, 'open'), { message: 'Unexpected server response: ' + status });
  }
  await denied(mobile, 401);
  await denied({ ...headers, 'Sec-Fetch-Site': 'cross-site' }, 403);

  async function open() {
    const socket = new WebSocket(endpoint, { headers });
    await once(socket, 'open');
    return socket;
  }
  function waitFor(socket: WebSocket, text: string) {
    return new Promise<string>((resolve, reject) => {
      let response = '';
      function cleanup() {
        socket.off('error', fail);
        socket.off('close', fail);
        socket.off('message', receive);
      }
      function fail() {
        cleanup();
        reject(new Error('Browser tunnel closed before receiving ' + text));
      }
      function receive(data: WebSocket.RawData) {
        response += data.toString();
        if (response.includes(text)) {
          cleanup();
          resolve(response);
        }
      }
      socket.once('error', fail);
      socket.once('close', fail);
      socket.on('message', receive);
    });
  }

  const http = await open();
  const page = waitFor(http, 'desktop /page?local=1');
  http.send(Buffer.from('GET http://' + target + '/page?local=1 HTTP/1.1\r\nHost: ' + target + '\r\nConnection: close\r\n\r\n'));
  assert.match(await page, /^HTTP\/1\.1 200/);
  http.close();

  const tunnel = await open();
  const connected = waitFor(tunnel, '\r\n\r\n');
  tunnel.send(Buffer.from('CONNECT ' + target + ' HTTP/1.1\r\nHost: ' + target + '\r\n\r\n'));
  assert.match(await connected, /^HTTP\/1\.1 200/);
  const tunneled = waitFor(tunnel, 'desktop /through-connect');
  tunnel.send(Buffer.from('GET /through-connect HTTP/1.1\r\nHost: ' + target + '\r\nConnection: close\r\n\r\n'));
  assert.match(await tunneled, /^HTTP\/1\.1 200/);
  tunnel.close();

  access.pairingCode(true);
  await denied(headers, 401);
});
