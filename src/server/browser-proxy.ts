import type { Server } from 'node:http';
import { createConnection } from 'node:net';
import { createProxy } from 'proxy';
import { WebSocketServer } from 'ws';
import type { AccessControl } from './access.js';

const MAX_CONNECTIONS = 64;
const BUFFER_LIMIT = 512 * 1024;
const IDLE_TIMEOUT = 120_000;

export function attachBrowserProxy(server: Server, access: AccessControl, authority: string) {
  const proxy = createProxy();
  const listener = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024, perMessageDeflate: false });
  const sockets = new Set<import('node:net').Socket>();
  proxy.on('connection', socket => {
    sockets.add(socket);
    socket.setTimeout(IDLE_TIMEOUT, () => socket.destroy());
    socket.once('close', () => sockets.delete(socket));
  });
  let port: Promise<number> | undefined;
  let closed = false;

  function start() {
    return port ??= new Promise<number>((resolve, reject) => {
      const error = (cause: Error) => { port = undefined; reject(cause); };
      proxy.once('error', error);
      proxy.listen(0, '127.0.0.1', () => {
        proxy.removeListener('error', error);
        const address = proxy.address();
        if (!address || typeof address === 'string') reject(new Error('Browser proxy unavailable'));
        else resolve(address.port);
      });
    });
  }

  server.on('upgrade', (req, socket, head) => {
    function reject(status: string) {
      if (socket.destroyed) return;
      socket.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    }
    if (closed || req.url !== '/api/mobile/browser-tunnel') return reject('404 Not Found');
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '') ||
        req.headers.host !== authority || req.headers['x-pocket-client'] !== 'lunel-android' ||
        req.headers['sec-fetch-site']) return reject('403 Forbidden');
    let session: string | undefined;
    try { session = access.authenticateDevice(req.headers.authorization); }
    catch { return reject('503 Service Unavailable'); }
    if (!session) return reject('401 Unauthorized');
    if (listener.clients.size >= MAX_CONNECTIONS) return reject('429 Too Many Requests');
    void start().then(proxyPort => {
      if (closed || socket.destroyed) return socket.destroy();
      if (!access.isValid(session)) return reject('401 Unauthorized');
      if (listener.clients.size >= MAX_CONNECTIONS) return reject('429 Too Many Requests');
      listener.handleUpgrade(req, socket, head, ws => {
        const upstream = createConnection({ host: '127.0.0.1', port: proxyPort });
        const close = () => { upstream.destroy(); ws.terminate(); };
        const checkAccess = setInterval(() => { if (!access.isValid(session)) close(); }, 5_000);
        upstream.setTimeout(IDLE_TIMEOUT, close);
        upstream.on('error', close);
        upstream.on('close', () => { if (ws.readyState === ws.OPEN) ws.close(); });
        upstream.on('data', data => {
          if (ws.bufferedAmount > BUFFER_LIMIT) return close();
          upstream.pause();
          ws.send(data, { binary: true }, error => error ? close() : upstream.resume());
        });
        ws.on('message', (frame, binary) => {
          if (!binary || !Buffer.isBuffer(frame) || upstream.writableLength > BUFFER_LIMIT) return close();
          if (!upstream.write(frame)) {
            ws.pause();
            upstream.once('drain', () => ws.resume());
          }
        });
        ws.on('error', close);
        ws.once('close', () => { clearInterval(checkAccess); upstream.destroy(); });
      });
    }).catch(() => reject('502 Bad Gateway'));
  });

  return () => {
    closed = true;
    for (const client of listener.clients) client.terminate();
    listener.close();
    for (const socket of sockets) socket.destroy();
    if (port) void port.then(() => proxy.close(), () => {});
  };
}
