import { createServer, type ServerResponse } from 'node:http';
import { readFile, realpath } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { DaemonAdapter } from '../daemon/adapter.js';
import { AttachmentStore } from './attachments.js';
import { AccessControl } from './access.js';
import { NewSessionManager } from './new-session.js';
import { PocketError } from '../daemon/types.js';
import { parseTurnOptions } from '../daemon/turn-options.js';
import { pairingImage, pairingLink } from './pairing.js';
import { attachBrowserProxy } from './browser-proxy.js';
import { fileRequest, openWorkspaceDownload, str } from './workspace-files.js';
import { gitRequest, gitRoot } from './workspace-git.js';
import { WorkspaceTerminals } from './workspace-terminal.js';
import type { PushNotifications } from './push.js';
import type { ComputerControlController } from './computer-control.js';

export function createApp(adapter: DaemonAdapter, port = 4317, options: { access: AccessControl; push?: PushNotifications; attachments?: AttachmentStore; origin?: string; webRoot?: URL; mobileOrigins?: string[]; workspace?: { defaultRoot: string; terminalBinary?: string }; computerControl?: ComputerControlController }) {
  const publicFiles: Record<string, [string, string]> = {
    '/': ['index.html', 'text/html; charset=utf-8'],
    '/push-worker.js': ['push-worker.js', 'text/javascript; charset=utf-8'],
    '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
    '/style.css': ['style.css', 'text/css; charset=utf-8'],
    '/apple-touch-icon.png': ['apple-touch-icon.png', 'image/png'],
    '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
    '/icon-192.png': ['icon-192.png', 'image/png'],
    '/icon-512.png': ['icon-512.png', 'image/png'],
  };
  const streams = new Set<ServerResponse>();
  const origin = options.origin ?? `http://127.0.0.1:${port}`;
  const address = new URL(origin);
  if (address.origin !== origin || (address.protocol !== 'https:' && origin !== `http://127.0.0.1:${port}`) || address.username || address.password) throw new Error('Configure an exact HTTPS PUBLIC_ORIGIN, or use numeric loopback HTTP');
  const { access } = options;
  const newSessions = new NewSessionManager(adapter);
  const workspace = options.workspace;
  const terminals = workspace?.terminalBinary ? new WorkspaceTerminals(workspace.terminalBinary, access) : undefined;
  const osErrors = new Set(['ENOENT', 'ENOTDIR', 'EISDIR', 'EACCES', 'EPERM', 'EEXIST', 'ENOSPC']);
  async function workspaceRoot(threadId: unknown) {
    const cwd = threadId === undefined ? workspace!.defaultRoot : await adapter.workingDirectory(str(threadId, 'thread ID', 128));
    return realpath(cwd);
  }
  const readJSON = async (req: import('node:http').IncomingMessage, limit = 70 * 1024) => {
    const chunks: Buffer[] = []; let size = 0;
    for await (const chunk of req) { size += chunk.length; if (size > limit) throw new PocketError('size', 'Request too large'); chunks.push(chunk); }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new PocketError('input', 'Invalid JSON'); }
  };
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' blob: data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    const json = (status: number, body: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    try {
      if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '')) return json(403, { error: 'proxy', message: 'Loopback proxy required' });
      if (req.method === 'GET' && req.url === '/healthz' && req.headers.host === `127.0.0.1:${port}`) return json(200, { ok: true });
      if (req.headers.host !== address.host) return json(403, { error: 'origin', message: 'Open Pocket at its configured address' });
      const url = new URL(req.url ?? '/', origin);
      const mobile = url.pathname.startsWith('/api/mobile/');
      if (mobile) {
        if (req.headers.origin || req.headers['sec-fetch-site'] || req.headers['x-pocket-client'] !== 'lunel-android') return json(403, { error: 'client', message: 'Native Pocket client required' });
        if (req.method === 'POST' && req.headers['content-type'] !== 'application/json') return json(403, { error: 'input', message: 'JSON request required' });
        url.pathname = '/api/' + url.pathname.slice('/api/mobile/'.length);
      } else {
        // Public shell/assets may be opened from external links. Browser APIs require the configured origin.
        const publicAsset = req.method === 'GET' && Object.hasOwn(publicFiles, url.pathname);
        if (!publicAsset && ((req.headers.origin && req.headers.origin !== origin) || req.headers['sec-fetch-site'] === 'cross-site')) return json(403, { error: 'origin', message: 'Open Pocket at its configured address' });
        const mutating = req.method === 'POST' || req.method === 'PATCH';
        if (mutating && (req.headers.origin !== origin || req.headers['content-type'] !== 'application/json' || req.headers['x-pocket-request'] !== '1')) return json(403, { error: 'csrf', message: 'Same-origin JSON request required' });
      }
      if (req.method === 'POST' && url.pathname === '/api/pair') {
        const input = await readJSON(req, 1024);
        if (mobile) return json(200, access.pairDevice(input?.code));
        await access.pair(req, res, origin, input?.code); return json(200, { authenticated: true });
      }
      const sessionId = mobile ? access.authenticateDevice(req.headers.authorization)
        : url.pathname.startsWith('/api/') ? await access.authenticate(req, res, origin) : undefined;
      if (req.method === 'GET' && url.pathname === '/api/session') {
        return json(200, { authenticated: !!sessionId, ...(!mobile && { privateAccess: origin.startsWith('https:') }) });
      }
      if (url.pathname.startsWith('/api/') && !sessionId) return json(401, { error: 'unauthorized', message: 'Pair this device to access Codex Pocket' });
      if (!mobile && url.pathname === '/api/pairing/android') {
        const addresses = options.mobileOrigins ?? [];
        if (req.method === 'GET') return json(200, { addresses });
        if (req.method === 'POST') {
          const input = await readJSON(req, 1024);
          if (!addresses.includes(input?.address)) throw new PocketError('input', 'Choose a configured Android address');
          if (!access.isValid(sessionId)) throw new PocketError('unauthorized', 'This device is unpaired');
          const { code, expiresAt } = access.issueMobilePairing();
          const image = await pairingImage(pairingLink(input.address, code));
          return json(200, { code, expiresAt, image });
        }
      }
      if (!mobile && options.push && url.pathname === '/api/notifications') {
        if (req.method === 'GET') return json(200, options.push.settings(sessionId!));
        if (req.method === 'POST') {
          const input = await readJSON(req, 8192);
          if (input?.enabled === false) options.push.disable(sessionId!);
          else if (input?.enabled === true) {
            if (input.threadId !== undefined) await adapter.attach(input.threadId);
            if (!access.isValid(sessionId)) throw new PocketError('unauthorized', 'This device is unpaired');
            options.push.enable(sessionId!, input.subscription);
            if (input.threadId !== undefined) options.push.follow(sessionId!, input.threadId);
          } else throw new PocketError('input', 'Choose whether notifications are enabled');
          return json(200, options.push.settings(sessionId!));
        }
      }
      if (req.method === 'POST' && url.pathname === '/api/logout') {
        if (mobile) {
          terminals?.closeOwner(sessionId!);
          access.revokeDevice(sessionId!);
          return json(200, { authenticated: false });
        }
        await access.logout(req, res, origin);
        if (sessionId) {
          try { options.push?.disable(sessionId); } catch { /* Revoking the session also prevents delivery. */ }
        }
        return json(200, { authenticated: false });
      }
      if (mobile && workspace && req.method === 'POST' && url.pathname === '/api/workspace') {
        const input = await readJSON(req, 24 * 1024 * 1024);
        if (!input || typeof input !== 'object' || Array.isArray(input)) throw new PocketError('input', 'Invalid workspace request');
        const { namespace, action, threadId, payload = {} } = input;
        if (typeof namespace !== 'string' || typeof action !== 'string' ||
          !payload || typeof payload !== 'object' || Array.isArray(payload)) throw new PocketError('input', 'Invalid workspace operation');
        const owner = sessionId!;
        try {
          if (namespace === 'terminal' && action !== 'spawn') {
            if (!terminals) throw new PocketError('unsupported', 'Terminal helper is unavailable');
            return json(200, terminals.request(owner, action, payload));
          }
          const cwd = await workspaceRoot(threadId);
          const root = namespace === 'workspace' || namespace === 'fs' ? await gitRoot(cwd) ?? cwd : cwd;
          if (!access.isValid(owner)) throw new PocketError('unauthorized', 'This device is unpaired');
          if (namespace === 'workspace' && action === 'info') return json(200, { rootDir: root, terminal: !!terminals });
          if (namespace === 'fs' && action === 'download') {
            const { fd, size } = await openWorkspaceDownload(root, payload.path);
            try {
              if (!access.isValid(owner)) throw new PocketError('unauthorized', 'This device is unpaired');
              res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment', 'Content-Length': size });
              if (size === 0) { res.end(); return; }
              await pipeline(fd.createReadStream({ start: 0, end: size - 1, autoClose: false }), res);
              return;
            } finally { await fd.close(); }
          }
          if (namespace === 'fs') {
            if (action === 'stat' && payload.relativeTo === 'cwd') {
              try { return json(200, await fileRequest(cwd, action, payload)); }
              catch (error) {
                if (cwd === root || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
              }
            }
            return json(200, await fileRequest(root, action, payload));
          }
          if (namespace === 'git') return json(200, await gitRequest(root, action, payload));
          if (namespace === 'terminal' && terminals) return json(200, await terminals.start(owner, cwd, payload));
          if (namespace === 'editor' && ['open', 'close', 'rename', 'delete'].includes(action)) {
            // The editor still reads/writes through fs. This transport has no file watcher.
            return json(200, {});
          }
          throw new PocketError('unsupported', 'Workspace operation is unavailable');
        } catch (error) {
          if (error instanceof PocketError) throw error;
          const code = (error as NodeJS.ErrnoException).code;
          if (code && osErrors.has(code)) {
            const messages: Record<string, string> = { ENOENT: 'Path not found', ENOTDIR: 'Path is not a directory',
              EISDIR: 'Choose a file', EACCES: 'Permission denied', EPERM: 'Permission denied',
              EEXIST: 'The destination already exists', ENOSPC: 'No space left on the host' };
            return json(code === 'ENOENT' ? 404 : code === 'EACCES' || code === 'EPERM' ? 403 : 409, { error: code, message: messages[code] });
          }
          throw new PocketError('workspace', 'Workspace operation failed on the host');
        }
      }
      if (req.method === 'GET' && url.pathname === '/api/computer-control') {
        if (!options.computerControl) throw new PocketError('unsupported', 'Computer controls are unavailable');
        return json(200, await options.computerControl.snapshot(url.searchParams.get('refresh') === '1'));
      }
      const computerSetting = /^\/api\/computer-control\/settings\/([a-z]+)$/.exec(url.pathname);
      // The web UI uses PATCH. The Android client's shared request helper sends
      // JSON bodies as POST, so accept both transports for the same operation.
      if ((req.method === 'PATCH' || req.method === 'POST') && computerSetting) {
        if (!options.computerControl) throw new PocketError('unsupported', 'Computer controls are unavailable');
        const state = await options.computerControl.update(computerSetting[1], await readJSON(req, 1024));
        return json(200, { setting: computerSetting[1], state });
      }
      if (req.method === 'POST' && url.pathname === '/api/computer-control/screen-off') {
        if (!options.computerControl) throw new PocketError('unsupported', 'Computer controls are unavailable');
        return json(200, await options.computerControl.screenOff());
      }
      if (req.method === 'GET' && url.pathname === '/api/status') return json(200, { ...adapter.status(), canAttachImages: !!options.attachments, canConfigureTurns: true, canPairAndroid: !!options.mobileOrigins?.length, canControlComputer: !!options.computerControl });
      if (mobile && req.method === 'GET' && url.pathname === '/api/skills') {
        return json(200, { skills: await adapter.skills(url.searchParams.get('threadId') ?? undefined) });
      }
      if (req.method === 'GET' && url.pathname === '/api/models') return json(200, { models: await adapter.models() });
      if (req.method === 'GET' && url.pathname === '/api/new-session/options') return json(200, await newSessions.options());
      if (req.method === 'POST' && url.pathname === '/api/new-session') return json(200, await newSessions.create(await readJSON(req, 80 * 1024), mobile));
      const newSession = /^\/api\/new-session\/([0-9a-f-]{36})$/i.exec(url.pathname);
      if (req.method === 'GET' && newSession) return json(200, await newSessions.get(newSession[1]));
      if (req.method === 'GET' && url.pathname === '/api/threads') return json(200, await adapter.list());
      if (mobile && req.method === 'GET' && url.pathname === '/api/thread-activity') return json(200, await adapter.activity());
      if (req.method === 'GET' && url.pathname === '/api/saved-threads') {
        const cursor = url.searchParams.get('cursor') ?? undefined;
        const search = url.searchParams.get('search') ?? undefined;
        if ((cursor?.length ?? 0) > 4096 || (search?.length ?? 0) > 200) throw new PocketError('input', 'Search or cursor too long');
        return json(200, await adapter.saved(cursor, search, !mobile || url.searchParams.get('metadataOnly') !== '1'));
      }
      const opening = /^\/api\/threads\/([a-zA-Z0-9_-]{1,128})\/open$/.exec(url.pathname);
      if (req.method === 'POST' && opening) {
        const input = await readJSON(req, 1024);
        if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length) throw new PocketError('input', 'Open a saved conversation by ID without configuration overrides');
        return json(200, { ...await adapter.open(opening[1]), loaded: true });
      }
      if (req.method === 'GET' && url.pathname === '/api/submissions') return json(200, adapter.outstanding());
      const attachment = /^\/api\/attachments\/([a-f0-9]{64})$/.exec(url.pathname);
      if (req.method === 'GET' && attachment && options.attachments) {
        const image = await options.attachments.get(attachment[1]);
        res.writeHead(200, { 'Content-Type': image.mime }); res.end(image.data); return;
      }
      const submission = /^\/api\/submissions\/([a-zA-Z0-9_-]{1,128})$/.exec(url.pathname);
      if (req.method === 'GET' && submission) return json(200, await adapter.submission(submission[1]));
      const match = /^\/api\/threads\/([a-zA-Z0-9_-]{1,128})\/(history|events|messages|interrupt|command|continuous)$/.exec(url.pathname);
      if (match) {
        const [, id, action] = match;
        if (mobile && req.method === 'POST' && action === 'continuous') {
          const input = await readJSON(req, 1024);
          if (typeof input?.enabled !== 'boolean') throw new PocketError('input', 'Choose whether to enable continuous mode');
          const continuousMode = await adapter.setContinuousMode(id, input.enabled, () => access.isValid(sessionId));
          return json(200, { continuousMode });
        }
        if (req.method === 'GET' && action === 'history') {
          const cursor = url.searchParams.get('cursor') ?? undefined;
          if (cursor && cursor.length > (cursor.startsWith('pocket:') ? 12_000 : 4096)) throw new PocketError('input', 'Cursor too long');
          const page = await adapter.history(id, cursor);
          return json(200, options.attachments ? await options.attachments.history(id, page) : page);
        }
        if (req.method === 'GET' && action === 'events') {
          if (streams.size >= 16) throw new PocketError('capacity', 'Too many browser streams');
          const release = await adapter.acquire(id);
          if (res.destroyed) { release(); return; }
          try { if (!mobile) options.push?.follow(sessionId!, id); } catch { /* A push storage failure cannot block the live transcript. */ }
          res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
          streams.add(res);
          const write = (event: string, data: unknown) => {
            if (res.writableLength > 128 * 1024) { res.destroy(); return; }
            res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
          };
          // Metadata only. Clients rehydrate authoritative bounded history on notices.
          const onEvent = (event: any) => {
            if (!access.isValid(sessionId)) { res.end(); return; }
            if (event.params.threadId !== id) return;
            const { method, params, sequence, requestId } = event;
            write('change', {
              sequence, method, needsCli: requestId !== undefined,
              ...((method === 'turn/completed' || method === 'turn/started') && { turnStatus: params.turn?.status, turnId: params.turn?.id }),
              ...(method === 'error' && params.willRetry === false && { turnStatus: 'failed', turnId: params.turnId }),
              ...(params.item?.type === 'contextCompaction' && { compaction: method === 'item/started' ? 'started' : method === 'item/completed' ? 'completed' : undefined, turnId: params.turnId }),
            });
          };
          const onState = () => { if (!access.isValid(sessionId)) { res.end(); return; } write('connection', adapter.status()); };
          adapter.on('event', onEvent); adapter.on('state', onState);
          write('ready', { rehydrate: true });
          const timer = setInterval(() => { if (!access.isValid(sessionId)) { res.end(); return; } res.write(': heartbeat\n\n'); }, 15_000);
          res.on('close', () => { clearInterval(timer); streams.delete(res); adapter.off('event', onEvent); adapter.off('state', onState); release(); });
          return;
        }
        if (req.method === 'POST' && action === 'interrupt') {
          const input = await readJSON(req, 1024);
          await adapter.interrupt(id, input?.turnId);
          return json(200, { threadId: id, turnId: input.turnId });
        }
        if (mobile && req.method === 'POST' && action === 'command') {
          return json(200, await adapter.command(id, await readJSON(req, 24 * 1024)));
        }
        if (req.method === 'POST' && action === 'messages') {
          const input = await readJSON(req, 28 * 1024 * 1024);
          if (!input || typeof input !== 'object') throw new PocketError('input', 'Invalid message');
          if (typeof input.text !== 'string' || Buffer.byteLength(input.text) > 64 * 1024) throw new PocketError('input', 'Invalid message text');
          const turnOptions = parseTurnOptions(input.options);
          const skills = input.skills === undefined ? [] : input.skills;
          if (!Array.isArray(skills) || skills.length > 16 || skills.some(skill => !skill ||
            typeof skill.name !== 'string' || skill.name.length > 160 ||
            typeof skill.path !== 'string' || skill.path.length > 4096)) {
            throw new PocketError('input', 'Invalid skill selection');
          }
          if (input.images?.length && !options.attachments) throw new PocketError('unsupported', 'Image attachments unavailable');
          await adapter.assertLoaded(id);
          const images = await options.attachments?.prepare(id, input.clientSubmissionId, input.images) ?? [];
          return json(200, await adapter.send(id, input.text, input.clientSubmissionId, images, input.question, input.expectedTurnId, turnOptions, skills.map(({ name, path }) => ({ name, path }))));
        }
      }
      if (mobile) return json(404, { error: 'not-found', message: 'Endpoint unavailable' });
      if (req.method === 'GET' && Object.hasOwn(publicFiles, url.pathname)) {
        const [file, contentType] = publicFiles[url.pathname];
        const data = await readFile(fileURLToPath(new URL(file, options.webRoot ?? new URL('../web/', import.meta.url))));
        res.writeHead(200, { 'Content-Type': contentType }); res.end(data); return;
      }
      json(404, { error: 'not-found', message: 'Endpoint unavailable' });
    } catch (error) {
      if (res.headersSent) { res.destroy(); return; }
      const code = error instanceof PocketError ? error.code : 'unavailable';
      const message = error instanceof PocketError ? error.message : 'Daemon unavailable; start Codex normally on the computer, or verify the explicitly selected socket';
      json(({ unauthorized: 401, forbidden: 403, workspace: 409, git: 409, terminal: 409, 'rate-limit': 429, 'not-found': 404, unloaded: 404, unsupported: 409, busy: 409, conflict: 409, input: 400, size: 413, capacity: 429, incompatible: 503 } as Record<string, number>)[code] ?? 503, { error: code, message });
    }
  });
  const closeBrowserProxy = attachBrowserProxy(server, access, address.host);
  return { server, origin, close: async () => {
    closeBrowserProxy();
    terminals?.close();
    for (const stream of streams) stream.end();
    server.closeIdleConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    adapter.close();
  } };
}
