import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as webPush from 'web-push';
import type { PushSubscription } from 'web-push';
import { DaemonAdapter } from '../daemon/adapter.js';
import { PocketError, type Notice } from '../daemon/types.js';
import type { AccessControl } from './access.js';

type Device = { subscription: PushSubscription; threads: string[] };

export class PushNotifications {
  private readonly file: string;
  private readonly state: { keys: ReturnType<typeof webPush.generateVAPIDKeys>; devices: Record<string, Device> };
  private readonly proxy?: string;
  private readonly delivered = new Set<string>();

  constructor(
    private readonly access: AccessControl,
    private readonly adapter: DaemonAdapter,
    private readonly subject: string,
    private readonly send = webPush.sendNotification,
  ) {
    this.file = join(access.directory, 'notifications.json');
    try { this.proxy = readFileSync(join(access.directory, 'notification-proxy'), 'utf8').trim() || undefined; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    try { this.state = JSON.parse(readFileSync(this.file, 'utf8')); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      this.state = { keys: webPush.generateVAPIDKeys(), devices: {} };
      this.save();
    }
    adapter.on('event', (event: Notice) => { void this.notify(event).catch(() => {}); });
    adapter.on('state', () => {
      if (adapter.transport.state === 'connected') void this.restore().catch(() => {});
    });
  }

  private save() {
    const temp = this.file + '.' + randomUUID();
    writeFileSync(temp, JSON.stringify(this.state), { mode: 0o600, flag: 'wx' });
    renameSync(temp, this.file);
  }

  settings(session: string) {
    return { publicKey: this.state.keys.publicKey, enabled: !!this.state.devices[session] };
  }

  enable(session: string, raw: unknown) {
    const { endpoint, keys } = (raw ?? {}) as Partial<PushSubscription>;
    let url;
    try { url = new URL(endpoint ?? ''); } catch { throw new PocketError('input', 'Invalid push subscription'); }
    const supported = url.hostname === 'fcm.googleapis.com' || url.hostname === 'updates.push.services.mozilla.com'
      || url.hostname.endsWith('.push.apple.com');
    if (!supported || url.protocol !== 'https:' || url.username || url.password || url.port
      || url.hash || url.pathname === '/' || (endpoint?.length ?? 0) > 2048
      || typeof keys?.p256dh !== 'string' || !/^[\w-]{87}$/.test(keys.p256dh)
      || typeof keys.auth !== 'string' || !/^[\w-]{22}$/.test(keys.auth)) {
      throw new PocketError('input', 'This browser push subscription is unsupported');
    }
    for (const [id, device] of Object.entries(this.state.devices)) {
      if (!this.access.isValid(id) || (id !== session && device.subscription.endpoint === url.href)) delete this.state.devices[id];
    }
    this.state.devices[session] = { subscription: { endpoint: url.href, keys: { p256dh: keys.p256dh, auth: keys.auth } }, threads: this.state.devices[session]?.threads ?? [] };
    this.save();
  }

  disable(session: string) {
    if (!this.state.devices[session]) return;
    delete this.state.devices[session];
    this.save();
  }

  follow(session: string, thread: string) {
    const device = this.state.devices[session];
    if (!device || device.threads.at(-1) === thread) return;
    device.threads = [...device.threads.filter(id => id !== thread), thread].slice(-16);
    this.save();
  }

  private async restore() {
    const ids = new Set(Object.entries(this.state.devices)
      .filter(([session]) => this.access.isValid(session)).flatMap(([, device]) => device.threads));
    if (!ids.size) return;
    for (const id of await this.adapter.loadedIds()) {
      if (ids.has(id)) await this.adapter.attach(id).catch(() => {});
    }
  }

  private async notify({ method, params }: Notice) {
    if (method !== 'turn/completed' || !['completed', 'failed'].includes(params.turn?.status)) return;
    if (typeof params.threadId !== 'string' || typeof params.turn.id !== 'string') return;
    const key = `${params.threadId}/${params.turn.id}`;
    if (this.delivered.has(key)) return;
    this.delivered.add(key);
    if (this.delivered.size > 512) this.delivered.delete(this.delivered.values().next().value!);

    const body = params.turn.status === 'completed' ? 'A Codex response finished.' : 'A Codex response ended with an error.';
    const payload = JSON.stringify({ body, tag: key });
    await Promise.all(Object.entries(this.state.devices).map(async ([session, device]) => {
      if (!this.access.isValid(session)) { this.disable(session); return; }
      if (!device.threads.includes(params.threadId)) return;
      try {
        await this.send(device.subscription, payload, { TTL: 600, timeout: 10_000, proxy: this.proxy, vapidDetails: { subject: this.subject, ...this.state.keys } });
      } catch (error) {
        if ([404, 410].includes((error as { statusCode?: number }).statusCode ?? 0) && this.state.devices[session] === device) this.disable(session);
      }
    }));
  }
}
