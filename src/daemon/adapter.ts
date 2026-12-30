import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { access, realpath, stat } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { homedir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { Transport } from './transport.js';
import { PocketError, type Thread, type ThreadActivity, type Page, type Notice, type Submission, type SavedPage, type QuestionTarget, type Entry, type ActiveCompaction, type ActiveRateLimitRetry } from './types.js';
import { isRetryableUpstreamError, rateLimitRetry } from './continuous.js';

export const sendLimitation = 'Use one device at a time. Use Send for idle messages or follow-ups to the displayed active turn.';
import { modelOption, parseTurnOptions, turnOverrides, type ModelOption, type TurnOptions } from './turn-options.js';

type ContinuousMode = {
  authorized: () => boolean;
  startedTurn?: string;
  retry?: AutomaticRetry;
  stoppedTurn?: string;
  finalError?: { turnId: string; retryable: boolean };
};
type AutomaticRetry = { turnId: string; mode: ContinuousMode };

/** Shared loaded-thread reader; HTTP and browser independent. */
export class DaemonAdapter extends EventEmitter {
  private attached = new Map<string, Promise<void>>();
  private creatingThreads = 0;
  private modelCache?: { expiresAt: number; models: ModelOption[] };
  private modelRequest?: Promise<ModelOption[]>;
  private leases = new Map<string, number>();
  private blocked = new Map<string, Set<string | number>>();
  private sequence = 0;
  // Only the currently streaming assistant item. The daemon owns completed history.
  private streamingReplies = new Map<string, Entry>();
  private activeCompactions = new Map<string, ActiveCompaction>();
  private activeRateLimitRetries = new Map<string, ActiveRateLimitRetry>();
  private continuousModes = new Map<string, ContinuousMode>();
  // Notifications can arrive before the daemon's history commit. Key by turn
  // so starting another turn does not erase a stop or error in that gap.
  private liveTurnOutcomes = new Map<string, NonNullable<Thread['latestTurn']>>();
  private latestOutcomeTurn = new Map<string, string>();
  private questionClaims = new Map<string, string>();
  private questionKey(id: string, target: QuestionTarget) { return JSON.stringify([id, target.turnId, target.itemId]); }
  private pendingQuestion(id: string, entries: Entry[]): QuestionTarget | null {
    for (const { turnId, item } of entries) {
      if (item.type === 'userMessage') return null;
      if (item.type === 'agentMessage' && item.delivery === 'async' && Array.isArray(item.questions) && item.questions.length && item.questions.every(q => q && typeof q.title === 'string' && q.title.trim())) {
        const target = { itemId: item.id, turnId };
        return this.questionClaims.has(this.questionKey(id, target)) ? null : target;
      }
    }
    return null;
  }
  private submissions = new Map<string, { record: Submission; hash: string; createdAt: number }>();
  private sending = new Set<string>();
  private interrupts = new Map<string, Promise<unknown>>();
  private terminal = new Map<string, string>();
  private reconciling = new Map<string, Promise<Submission>>();
  constructor(readonly transport: Transport) {
    super();
    transport.on('state', () => {
      if (transport.state !== 'connected') {
        this.attached.clear(); this.blocked.clear(); this.streamingReplies.clear(); this.activeCompactions.clear(); this.activeRateLimitRetries.clear();
        for (const mode of this.continuousModes.values()) {
          mode.startedTurn = mode.stoppedTurn = undefined;
          mode.retry = undefined;
          mode.finalError = undefined;
        }
        this.modelCache = undefined;
        this.modelRequest = undefined;
      } else {
        for (const id of this.continuousModes.keys()) {
          if (this.continuousMode(id)) void this.attach(id).catch(() => { /* A later history read can restore the subscription. */ });
        }
      }
      this.emit('state');
    });
    transport.on('notice', (notice: Notice) => {
      const id = notice.params.threadId;
      if (this.attached.has(id)) {
        this.trackStreamingReply(notice);
        this.trackCompaction(notice);
        this.trackTurnOutcome(notice);
        this.trackRateLimitRetry(notice);
      }
      if (notice.requestId !== undefined && id) {
        const requests = this.blocked.get(id) ?? new Set(); requests.add(notice.requestId); this.blocked.set(id, requests);
      }
      if (notice.method === 'serverRequest/resolved') this.blocked.get(id)?.delete(notice.params.requestId);
      if (notice.method === 'turn/completed' && id && notice.params.turn?.id) {
        const turn = notice.params.turn;
        const duplicate = this.terminal.has(id + '/' + turn.id);
        this.terminal.set(`${id}/${turn.id}`, turn.status);
        if (this.terminal.size > 1000) this.terminal.delete(this.terminal.keys().next().value!);
        for (const { record } of this.submissions.values()) if (record.threadId === id && record.turnId === turn.id) this.finish(record, turn.status);
        if (!duplicate) this.trackContinuousMode(notice);
      } else if (id) this.trackContinuousMode(notice);
      this.emit('event', { sequence: ++this.sequence, ...notice });
    });
  }
  private errorText(error: unknown): string | undefined {
    const message = (error as { message?: unknown } | null)?.message;
    return typeof message === 'string' && message.trim() ? message : undefined;
  }
  private trackRateLimitRetry({ method, params }: Notice) {
    const { threadId, turnId, turn, error, willRetry, item } = params;
    const current = this.activeRateLimitRetries.get(threadId);
    if (method === 'error' && willRetry === true && this.validId(turnId) &&
        !this.terminal.has(threadId + '/' + turnId) && !this.liveTurnOutcomes.has(threadId + '/' + turnId)) {
      const retry = rateLimitRetry(turnId, error);
      if (retry) { this.activeRateLimitRetries.set(threadId, retry); return; }
    }
    if (current && (method === 'thread/closed' ||
      (method === 'turn/started' && turn?.id !== current.turnId) ||
      (method === 'turn/completed' && turn?.id === current.turnId) ||
      (turnId === current.turnId && (method === 'error' || method.endsWith('/delta') ||
        (method === 'item/started' && item?.type !== 'userMessage'))))) {
      this.activeRateLimitRetries.delete(threadId);
    }
  }
  private continuousMode(id: string) {
    const mode = this.continuousModes.get(id);
    if (mode && !mode.authorized()) { this.continuousModes.delete(id); return undefined; }
    return mode;
  }
  async setContinuousMode(id: string, enabled: boolean, authorized: () => boolean) {
    if (!enabled) { this.continuousModes.delete(id); return false; }
    await this.attach(id);
    if (!authorized()) throw new PocketError('unauthorized', 'This device is unpaired');
    if (!this.attached.has(id)) throw new PocketError('conflict', 'Send a first message before enabling continuous mode');
    if (!this.continuousMode(id)) this.continuousModes.set(id, { authorized });
    return true;
  }
  private trackContinuousMode({ method, params }: Notice) {
    const { threadId, turnId, turn, error, willRetry } = params;
    if (method === 'thread/closed') { this.continuousModes.delete(threadId); return; }
    if (method !== 'turn/started' && method !== 'turn/completed' && (method !== 'error' || willRetry !== false)) return;
    if (!this.attached.has(threadId)) return;
    const mode = this.continuousMode(threadId);
    if (!mode) return;
    if (method === 'turn/started' && this.validId(turn?.id) && mode.startedTurn !== turn.id) {
      mode.startedTurn = turn.id;
      if (mode.retry?.turnId !== turn.id) mode.retry = undefined;
      if (mode.stoppedTurn !== turn.id) mode.stoppedTurn = undefined;
      if (mode.finalError?.turnId !== turn.id) mode.finalError = undefined;
    } else if (method === 'error' && willRetry === false && this.validId(turnId) &&
        (!mode.startedTurn || mode.startedTurn === turnId) && !this.terminal.has(threadId + '/' + turnId)) {
      const retryable = isRetryableUpstreamError(error);
      mode.finalError = { turnId, retryable };
      if (retryable) this.queueRetry(threadId, turnId, mode);
      else if (mode.retry?.turnId === turnId) mode.retry = undefined;
    } else if (method === 'turn/completed' && this.validId(turn?.id) && (!mode.startedTurn || mode.startedTurn === turn.id)) {
      const retryable = turn.status === 'failed' && (turn.error ? isRetryableUpstreamError(turn.error) :
        mode.finalError?.turnId === turn.id && mode.finalError?.retryable);
      if (retryable) this.queueRetry(threadId, turn.id, mode);
      else if (mode.retry?.turnId === turn.id) mode.retry = undefined;
      mode.finalError = undefined;
    }
  }
  private queueRetry(id: string, turnId: string, mode: ContinuousMode) {
    if (mode.stoppedTurn === turnId || mode.retry?.turnId === turnId) return;
    const retry = mode.retry = { turnId, mode };
    setImmediate(() => void this.retryFailedTurn(id, retry));
  }
  private async retryFailedTurn(id: string, retry: AutomaticRetry) {
    if (!this.canRetryTurn(id, retry)) return;
    try {
      // Don't hold the Pocket send lock while waiting for the terminal state to reach history.
      await this.readFailedTurn(id, retry);
      if (!this.canRetryTurn(id, retry)) return;
      // If the completion notice was missed, the verified history can still settle
      // an accepted Pocket write for this exact turn. Never settle an unknown write.
      for (const { record } of this.submissions.values()) {
        if (record.threadId === id && record.turnId === retry.turnId && record.state === 'accepted') this.finish(record, 'failed');
      }
      const record = await this.send(id, 'retry', randomUUID(), [], undefined, undefined, undefined, [], retry);
      if (record.state === 'outcome-unknown' && this.continuousModes.get(id) === retry.mode) this.continuousModes.delete(id);
      if (record.state === 'outcome-unknown' || (record.state === 'failed' && !record.turnId)) {
        console.warn('[continuous] retry submission:', record.state);
      }
    } catch (error) {
      // Report a skipped retry without logging any thread IDs, messages or RPC payloads.
      if (this.canRetryTurn(id, retry)) {
        console.warn('[continuous] retry skipped:', error instanceof PocketError ? error.code : 'unexpected-error');
      }
    }
  }
  private canRetryTurn(id: string, retry: AutomaticRetry) {
    return this.transport.state === 'connected' && this.continuousMode(id) === retry.mode &&
      retry.mode.retry === retry && retry.mode.stoppedTurn !== retry.turnId;
  }
  private async readFailedTurn(id: string, retry: AutomaticRetry, waits = [0, 50, 150, 350, 700, 1250]) {
    // The page can be empty or still show the preceding turn before the projection catches up.
    // A final error alone never authorizes a write: require the same failed turn at the head.
    for (const wait of waits) {
      if (wait) await delay(wait);
      if (!this.canRetryTurn(id, retry)) break;
      if (waits.length > 1 && this.sending.has(id)) continue;
      const [{ data: [latest, prior] }, thread] = await Promise.all([
        this.turnHeaders(id, 2), this.readMetadata(id).catch(() => undefined),
      ]);
      if (!this.canRetryTurn(id, retry)) break;
      if (prior?.id === retry.turnId) break;
      if (latest?.id !== retry.turnId) continue;
      if (latest.status === 'failed' && thread && ['idle', 'systemError'].includes(thread.status.type)) return thread;
      if (latest.status === 'completed') break;
      // The daemon may mark a stale in-progress projection as interrupted when the thread goes idle.
      // A live interruption cancels the retry independently; wait for the persisted failure here.
    }
    throw new PocketError('conflict', 'The failed turn is no longer the latest recorded turn');
  }
  private trackTurnOutcome({ method, params }: Notice) {
    const { threadId, turnId, turn, error, willRetry } = params;
    const outcomeId = method === 'error' && willRetry === false ? turnId
      : method === 'turn/completed' && (turn?.status === 'failed' || turn?.status === 'interrupted') ? turn.id : undefined;
    if (this.validId(outcomeId)) {
      const key = threadId + '/' + outcomeId;
      const status = method === 'error' ? 'failed' : turn.status;
      const message = status === 'failed' ? this.errorText(method === 'error' ? error : turn.error) ?? this.liveTurnOutcomes.get(key)?.error : undefined;
      const completedAt = this.liveTurnOutcomes.get(key)?.completedAt ?? Date.now();
      this.liveTurnOutcomes.set(key, { id: outcomeId, status, completedAt, ...(message !== undefined && { error: message }) });
      this.latestOutcomeTurn.set(threadId, outcomeId);
      if (this.liveTurnOutcomes.size > 256) {
        const oldest = this.liveTurnOutcomes.keys().next().value!;
        this.liveTurnOutcomes.delete(oldest);
        const [owner, turnId] = oldest.split('/');
        if (this.latestOutcomeTurn.get(owner) === turnId) this.latestOutcomeTurn.delete(owner);
      }
    } else if (method === 'turn/started' || method === 'thread/closed') {
      this.latestOutcomeTurn.delete(threadId);
    } else if (method === 'turn/completed' && this.validId(turn?.id)) {
      this.liveTurnOutcomes.delete(threadId + '/' + turn.id);
      if (this.latestOutcomeTurn.get(threadId) === turn.id) this.latestOutcomeTurn.delete(threadId);
    }
  }
  private trackCompaction({ method, params }: Notice) {
    const { threadId, turnId, item, startedAtMs } = params;
    if (method === 'item/started' && item?.type === 'contextCompaction' && this.validId(turnId) && this.validId(item.id)) {
      this.activeCompactions.set(threadId, {
        turnId, itemId: item.id,
        ...(Number.isSafeInteger(startedAtMs) && startedAtMs > 0 && { startedAtMs }),
      });
      return;
    }
    const active = this.activeCompactions.get(threadId);
    if (active && (method === 'thread/closed' ||
      (method === 'item/completed' && turnId === active.turnId && item?.type === 'contextCompaction' && item.id === active.itemId) ||
      (method === 'turn/completed' && params.turn?.id === active.turnId) ||
      (method === 'turn/started' && this.validId(params.turn?.id) && params.turn.id !== active.turnId) ||
      (method === 'error' && turnId === active.turnId && params.willRetry === false))) {
      this.activeCompactions.delete(threadId);
    }
  }
  private trackStreamingReply({ method, params }: Notice) {
    const { threadId, turnId, item, delta } = params;
    const current = this.streamingReplies.get(threadId);
    if (method === 'item/started' && item?.type === 'agentMessage' && typeof item.text === 'string') {
      this.streamingReplies.set(threadId, { turnId, item: { id: item.id, type: item.type, text: item.text } });
    } else if (current && method === 'item/agentMessage/delta' && current.turnId === turnId && current.item.id === params.itemId && typeof delta === 'string') {
      const text = current.item.text ?? '';
      if (text.length + delta.length <= 1024 * 1024) current.item.text = text + delta;
      else this.streamingReplies.delete(threadId);
    } else if (current && ((method === 'item/completed' && current.turnId === turnId && current.item.id === item?.id)
        || (method === 'turn/completed' && current.turnId === params.turn?.id))) {
      this.streamingReplies.delete(threadId);
    }
  }
  status() { return { connection: this.transport.state, version: this.transport.version, canSend: this.transport.state === 'connected', canBrowseHistory: true, limitation: sendLimitation, history: 'thread/items/list, 50 items per page' }; }
  async loadedIds(): Promise<string[]> {
    const ids: string[] = []; let cursor: string | null = null;
    for (let n = 0; n < 20; n++) {
      const page: { data: string[]; nextCursor?: string | null } = await this.transport.request('thread/loaded/list', { cursor, limit: 100 });
      if (!Array.isArray(page.data)) throw new PocketError('incompatible', 'Loaded-thread listing unsupported');
      ids.push(...page.data); cursor = page.nextCursor ?? null;
      if (!cursor) return [...new Set(ids)];
    }
    throw new PocketError('capacity', 'Loaded conversation list exceeds supported bound');
  }
  async assertLoaded(id: string) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id) || !(await this.loadedIds()).includes(id)) throw new PocketError('unloaded', 'Choose a conversation already loaded in the selected daemon');
  }
  private validId(id: string) { return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id); }
  private validCursor(cursor: unknown) { return cursor === undefined || cursor === null || (typeof cursor === 'string' && cursor.length <= 4096); }
  private sanitize(thread: any, id?: string): Thread {
    if (!thread || typeof thread !== 'object' || !this.validId(thread.id) || (id !== undefined && thread.id !== id) || typeof thread.cwd !== 'string' || !thread.status || typeof thread.status !== 'object' || typeof thread.status.type !== 'string') throw new PocketError('incompatible', 'Thread metadata unsupported');
    const model = typeof thread.model === 'string' && /^[\w./:+-]{1,128}$/.test(thread.model) ? thread.model : undefined;
    const reasoningEffort = typeof thread.reasoningEffort === 'string' && /^[a-z][a-z_-]{0,31}$/.test(thread.reasoningEffort) ? thread.reasoningEffort : undefined;
    return {
      id: thread.id,
      name: typeof thread.name === 'string' || thread.name === null ? thread.name : undefined,
      cwd: thread.cwd,
      preview: typeof thread.preview === 'string' ? thread.preview.slice(0, 120) : undefined,
      model,
      reasoningEffort,
      status: thread.status,
      updatedAt: typeof thread.updatedAt === 'number' ? thread.updatedAt : undefined,
      recencyAt: typeof thread.recencyAt === 'number' || thread.recencyAt === null ? thread.recencyAt : undefined,
    };
  }
  private async readMetadata(id: string): Promise<Thread> {
    const { thread } = await this.transport.request('thread/read', { threadId: id, includeTurns: false });
    return this.sanitize(thread, id);
  }
  private async turnHeaders(id: string, limit: number, cursor?: string): Promise<{ data: NonNullable<Thread['latestTurn']>[]; nextCursor?: string }> {
    try {
      const page = await this.transport.request<{ data: { id: string; status: string; error?: unknown; completedAt?: number }[]; nextCursor?: string }>('thread/turns/list', {
        threadId: id, limit, sortDirection: 'desc', itemsView: 'notLoaded', ...(cursor && { cursor }),
      });
      if (Array.isArray(page?.data)) return {
        data: page.data.slice(0, limit).flatMap(turn => {
          if (!this.validId(turn?.id) || !['inProgress', 'completed', 'failed', 'interrupted'].includes(turn.status)) return [];
          const error = this.errorText(turn.error);
          return [{ id: turn.id, status: turn.status, ...(error !== undefined && { error }),
            ...(Number.isSafeInteger(turn.completedAt) && turn.completedAt! > 0 && { completedAt: turn.completedAt }) }];
        }),
        nextCursor: typeof page.nextCursor === 'string' && this.validCursor(page.nextCursor) ? page.nextCursor : undefined,
      };
    } catch { /* Older daemons may not expose turn headers. */ }
    return { data: [] };
  }
  private async historyTurns(id: string, oldest: string | undefined, hasOlder: boolean, newerBoundary?: string, checkpoint?: string): Promise<{
    latest?: Thread['latestTurn'];
    window: NonNullable<Thread['latestTurn']>[];
    aligned: boolean;
    nextCheckpoint?: string;
  }> {
    // Keep the opaque turn cursor at the page containing the oldest item.
    // Subsequent item pages resume there, even when a single turn spans pages.
    const turns: NonNullable<Thread['latestTurn']>[] = [];
    let cursor = checkpoint;
    let nextCheckpoint: string | undefined;
    let complete = false;
    for (let i = 0; i < 20; i++) {
      const page = await this.turnHeaders(id, 50, cursor);
      turns.push(...page.data);
      if (hasOlder && page.data.some(turn => turn.id === oldest)) { nextCheckpoint = cursor; complete = true; break; }
      if (!page.nextCursor) { complete = true; break; }
      if (page.nextCursor === cursor || !page.data.length) break;
      cursor = page.nextCursor;
    }
    const boundary = newerBoundary ? turns.findIndex(turn => turn.id === newerBoundary) : -1;
    const oldestIndex = oldest ? turns.findIndex(turn => turn.id === oldest) : -1;
    const aligned = (!newerBoundary || boundary !== -1) && (!hasOlder || oldestIndex !== -1) && complete;
    // The daemon may invalidate a cursor when it rebuilds history. Recover
    // the window from the beginning before falling back to item-backed turns.
    if (checkpoint && !aligned) return this.historyTurns(id, oldest, hasOlder, newerBoundary);
    // Keep the boundary header for ordering the older page when that turn
    // spans both pages. The caller emits its outcome only on the newer page.
    const window = turns.slice(Math.max(0, boundary), hasOlder && oldestIndex !== -1 ? oldestIndex + 1 : undefined);
    return { latest: checkpoint ? undefined : turns[0], window, aligned, nextCheckpoint };
  }
  private historyCursor(cursor?: string): { itemsCursor?: string; newerBoundary?: string; checkpoint?: string } {
    if (!cursor?.startsWith('pocket:')) return { itemsCursor: cursor };
    try {
      const [itemsCursor, newerBoundary, checkpoint] = JSON.parse(Buffer.from(cursor.slice(7), 'base64url').toString('utf8'));
      if (typeof itemsCursor === 'string' && this.validCursor(itemsCursor) && this.validId(newerBoundary) &&
          (checkpoint === undefined || (typeof checkpoint === 'string' && this.validCursor(checkpoint)))) return { itemsCursor, newerBoundary, checkpoint };
    } catch { /* Invalid client cursor. */ }
    throw new PocketError('input', 'Invalid history cursor');
  }
  private withLatest(thread: Thread, stored?: NonNullable<Thread['latestTurn']>): Thread {
    const turnId = stored?.id ?? this.latestOutcomeTurn.get(thread.id);
    thread.latestTurn = stored ? this.withTurnOutcome(thread.id, stored)
      : turnId ? this.liveTurnOutcomes.get(thread.id + '/' + turnId) : undefined;
    return thread;
  }
  private withTurnOutcome(id: string, stored: NonNullable<Thread['latestTurn']>) {
    const live = this.liveTurnOutcomes.get(id + '/' + stored.id);
    if (!live || stored.status === 'interrupted') return stored;
    const completedAt = stored.completedAt ?? live.completedAt;
    if (live.status === 'interrupted') return { ...stored, ...live, completedAt, error: undefined };
    return { ...stored, ...live, completedAt, ...(stored.error !== undefined && { error: stored.error }) };
  }
  async read(id: string): Promise<Thread> {
    await this.assertLoaded(id);
    const thread = await this.readMetadata(id);
    return this.withLatest(thread, (await this.turnHeaders(id, 1)).data[0]);
  }
  private listing?: Promise<Thread[]>;
  list() {
    // LAN and Tailscale can point at the same host. Share concurrent reads
    // so polling clients don't multiply the daemon's bounded turn requests.
    return this.listing ??= this.listLoaded(1).then(threads => threads.map(({ recentTurns: _, ...thread }) => thread)).finally(() => { this.listing = undefined; });
  }
  private listingActivity?: Promise<ThreadActivity[]>;
  activity() {
    return this.listingActivity ??= this.listLoaded(5).finally(() => { this.listingActivity = undefined; });
  }
  private async listLoaded(turnLimit: number) {
    const ids = await this.loadedIds(); const result: ThreadActivity[] = [];
    // Bound parallel RPCs; threads may disappear between listing and reading.
    for (let i = 0; i < ids.length; i += 8) {
      const pages = await Promise.allSettled(ids.slice(i, i + 8).map(async id => {
        const thread = await this.readMetadata(id);
        if (!thread.name?.trim() && !thread.preview?.trim() && (turnLimit === 1 || thread.status.type !== 'active')) return null;
        const turns = (await this.turnHeaders(id, turnLimit)).data;
        this.withLatest(thread, turns[0]);
        // Metadata can still say active when a definitive failure or stop has
        // arrived for the turn that the daemon believes is still running.
        if (turnLimit > 1 && thread.status.type === 'active' && turns[0]?.status === 'inProgress') {
          if (thread.latestTurn?.status === 'failed') thread.status = { type: 'systemError' };
          else if (thread.latestTurn?.status === 'interrupted') thread.status = { type: 'idle' };
        }
        return { ...thread, recentTurns: turns.slice(1).map(turn => this.withTurnOutcome(id, turn)) };
      }));
      for (const page of pages) if (page.status === 'fulfilled' && page.value) result.push(page.value);
    }
    return result.sort((a, b) => (b.recencyAt ?? b.updatedAt ?? 0) - (a.recencyAt ?? a.updatedAt ?? 0));
  }
  async saved(cursor?: string, search?: string, includeTurns = true): Promise<SavedPage> {
    if (!this.validCursor(cursor)) throw new PocketError('input', 'Invalid saved-thread cursor');
    if (search !== undefined && typeof search !== 'string') throw new PocketError('input', 'Invalid saved-thread search');
    const trimmed = search?.trim();
    if (trimmed && trimmed.length > 200) throw new PocketError('input', 'Saved-thread search is too long');
    const loaded = new Set(await this.loadedIds());
    const params: Record<string, unknown> = { cursor: cursor ?? null, limit: 50, sortKey: 'recency_at', sortDirection: 'desc', archived: false, useStateDbOnly: true, modelProviders: [] };
    if (trimmed) params.searchTerm = trimmed;
    const page: any = await this.transport.request('thread/list', params);
    if (!page || !Array.isArray(page.data) || page.data.length > 50 || !this.validCursor(page.nextCursor) || (page.nextCursor !== null && page.nextCursor !== undefined && typeof page.nextCursor !== 'string')) throw new PocketError('incompatible', 'Saved-thread listing unsupported');
    const data = page.data.map((record: any) => ({ ...this.sanitize(record), loaded: loaded.has(record.id) })).filter((thread: Thread) => !!(thread.name?.trim() || thread.preview?.trim()));
    const live = includeTurns ? data.filter((thread: Thread & { loaded: boolean }) => thread.loaded) : [];
    for (let i = 0; i < live.length; i += 8) {
      await Promise.all(live.slice(i, i + 8).map(async (thread: Thread) => this.withLatest(thread, (await this.turnHeaders(thread.id, 1)).data[0])));
    }
    return { data, nextCursor: page.nextCursor ?? null };
  }
  private async reconcileOpen(id: string): Promise<Thread | null> {
    try {
      if (!(await this.loadedIds()).includes(id)) return null;
      const thread = await this.readMetadata(id);
      // The ambiguous resume is now confirmed by the daemon's loaded list and
      // authoritative metadata read. Retain that subscription without retrying.
      if (!this.attached.has(id)) this.attached.set(id, Promise.resolve());
      return thread;
    } catch { return null; /* Absence or failed reconciliation preserves unknown. */ }
  }
  private async authoritativeOpen(id: string): Promise<Thread> {
    if (!(await this.loadedIds()).includes(id)) throw new PocketError('incompatible', 'Daemon did not load the selected conversation');
    return this.readMetadata(id);
  }
  async open(id: string): Promise<Thread> {
    if (!this.validId(id)) throw new PocketError('input', 'Invalid conversation ID');
    const loaded = (await this.loadedIds()).includes(id);
    if (loaded) { await this.attachShared(id); return this.authoritativeOpen(id); }
    const metadata = await this.readMetadata(id);
    if (!metadata.name?.trim() && !metadata.preview?.trim()) throw new PocketError('not-found', 'Conversation metadata unavailable');
    const promise = this.attachShared(id, true).then(() => this.authoritativeOpen(id)).catch(async error => {
      if (error instanceof PocketError && error.code === 'outcome-unknown') {
        const recovered = await this.reconcileOpen(id);
        if (recovered) return recovered;
      }
      throw error;
    });
    return promise;
  }
  private async attachShared(id: string, resume = false) {
    if (!this.attached.has(id)) {
      if (this.attached.size >= 32) throw new PocketError('capacity', 'Subscription limit reached; restart this local app to release owned subscriptions');
      const promise = this.transport.request('thread/resume', { threadId: id, excludeTurns: true }, resume).then(() => {}).catch(async error => {
        // A loaded draft can survive a Pocket restart in the daemon, but has
        // no rollout to resume yet. Retry the subscription after its first turn.
        if (resume || !(error instanceof PocketError) || error.code !== 'rpc' ||
            error.message !== `no rollout found for thread id ${id}` || !(await this.hasNoMaterializedTurns(id))) throw error;
        if (this.attached.get(id) === promise) this.attached.delete(id);
      });
      this.attached.set(id, promise);
      promise.catch(() => { if (this.attached.get(id) === promise) this.attached.delete(id); });
    }
    await this.attached.get(id);
  }
  async attach(id: string) {
    await this.assertLoaded(id);
    // thread/start owns the newly-created thread and registers it here before
    // the initial message is sent. The loaded guard above remains mandatory;
    // this avoids a second thread/resume for the daemon-owned subscription.
    if (this.attached.has(id)) { await this.attached.get(id); return; }
    await this.attachShared(id);
  }

  async models(): Promise<ModelOption[]> {
    if (this.modelCache && this.modelCache.expiresAt > Date.now()) return this.modelCache.models;
    if (this.modelRequest) return this.modelRequest;
    const request = this.readModels().then(models => {
      if (this.modelRequest === request) this.modelCache = { expiresAt: Date.now() + 60_000, models };
      return models;
    }).finally(() => {
      if (this.modelRequest === request) this.modelRequest = undefined;
    });
    this.modelRequest = request;
    return request;
  }

  private async readModels(): Promise<ModelOption[]> {
    const models = new Map<string, ModelOption>();
    const visited = new Set<string>();
    let cursor: string | null = null;
    do {
      const result: { data?: unknown; nextCursor?: unknown } = await this.transport.request('model/list', {
        cursor, limit: 50, includeHidden: false,
      });
      if (!Array.isArray(result?.data)) throw new PocketError('incompatible', 'The Codex daemon did not return a model catalog');
      for (const row of result.data) {
        const model = modelOption(row);
        if (model) models.set(model.id, model);
      }
      cursor = typeof result.nextCursor === 'string' && result.nextCursor ? result.nextCursor : null;
      if (cursor) {
        if (visited.has(cursor) || visited.size >= 19) throw new PocketError('incompatible', 'Invalid model catalog pagination');
        visited.add(cursor);
      }
    } while (cursor);
    return [...models.values()];
  }

  async workingDirectory(id: string) {
    await this.assertLoaded(id);
    return (await this.readMetadata(id)).cwd;
  }

  async skills(id?: string) {
    const cwd = id ? (await this.read(id)).cwd : (await this.newSessionOptions()).defaultParent;
    const { data } = await this.transport.request('skills/list', { cwds: [cwd] });
    if (!Array.isArray(data)) throw new PocketError('incompatible', 'Codex skill listing unavailable');
    const skills: { name: string; path: string; label: string; description: string }[] = [];
    for (const scope of data) {
      if (!Array.isArray(scope?.skills)) continue;
      for (const skill of scope.skills) {
        if (skill?.enabled !== true || typeof skill.name !== 'string' ||
          typeof skill.path !== 'string' || !skill.path.startsWith('/')) continue;
        skills.push({
          name: skill.name, path: skill.path,
          label: typeof skill.interface?.displayName === 'string' ? skill.interface.displayName : skill.name,
          description: String(skill.interface?.shortDescription ?? skill.shortDescription ?? skill.description ?? '').slice(0, 400),
        });
      }
    }
    return skills;
  }

  async command(id: string, input: unknown) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new PocketError('input', 'Invalid Codex command');
    const { command, argument = '' } = input as Record<string, unknown>;
    if (typeof argument !== 'string' || Buffer.byteLength(argument) > 16 * 1024) throw new PocketError('input', 'Command argument is too long');
    const value = argument.trim();
    await this.assertLoaded(id);
    const threadId = id;
    switch (command) {
      case 'goal': {
        if (!value || value === 'edit') return this.transport.request('thread/goal/get', { threadId });
        if (value === 'clear') return this.transport.request('thread/goal/clear', { threadId, origin: 'user' }, true);
        const status = value === 'pause' ? 'paused' : 'active';
        const objective = ['pause', 'resume'].includes(value) ? undefined : value;
        await this.attach(id);
        return this.transport.request('thread/goal/set', { threadId, origin: 'user', status, ...(objective && { objective }) }, true);
      }
      case 'compact':
        if (value) throw new PocketError('input', '/compact takes no argument');
        await this.attach(id);
        return this.transport.request('thread/compact/start', { threadId }, true);
      case 'review': {
        await this.attach(id);
        const target = value ? { type: 'custom', instructions: value } : { type: 'uncommittedChanges' };
        return this.transport.request('review/start', { threadId, target }, true);
      }
      case 'fork': {
        if (value) throw new PocketError('input', '/fork takes no argument');
        if (this.attached.size + this.creatingThreads >= 32) throw new PocketError('capacity', 'Subscription limit reached');
        this.creatingThreads++;
        try {
          const { thread } = await this.transport.request('thread/fork', { threadId, excludeTurns: true }, true);
          const forked = this.sanitize(thread);
          this.attached.set(forked.id, Promise.resolve());
          return { thread: forked };
        } finally { this.creatingThreads--; }
      }
      default: throw new PocketError('input', 'Unknown Codex command');
    }
  }

  private async skillInputs(threadId: string, selections: { name: string; path: string }[]) {
    if (!selections.length) return [];
    const available = await this.skills(threadId);
    return selections.map(({ name, path }) => {
      if (!available.some(skill => skill.name === name && skill.path === path)) {
        throw new PocketError('input', 'Selected skill is no longer enabled in this workspace');
      }
      return { type: 'skill', name, path };
    });
  }

  async resolveTurnOptions(options: TurnOptions | undefined, threadModel?: string) {
    return options ? turnOverrides(options, options.model || options.mode ? await this.models() : [], threadModel) : {};
  }

  async newSessionOptions(): Promise<{ directories: string[]; defaultParent: string }> {
    const loaded = await this.list();
    const directories: string[] = [];
    for (const thread of loaded) {
      if (!thread.cwd.startsWith('/') || directories.includes(thread.cwd)) continue;
      try {
        const candidate = await realpath(thread.cwd);
        const info = await stat(candidate);
        await access(candidate, fsConstants.R_OK | fsConstants.W_OK | fsConstants.X_OK);
        if (info.isDirectory() && !directories.includes(candidate)) directories.push(candidate);
      } catch { /* Stale or inaccessible loaded cwd is not a creation option. */ }
      if (directories.length >= 20) break;
    }
    const home = homedir();
    const dev = `${home}/dev`;
    let defaultParent = home;
    try { if ((await stat(dev)).isDirectory()) defaultParent = await realpath(dev); } catch { /* home is the fallback */ }
    return { directories, defaultParent };
  }

  async startSession(cwd: string): Promise<Thread> {
    if (this.attached.size + this.creatingThreads >= 32) throw new PocketError('capacity', 'Subscription limit reached; restart this local app to release owned subscriptions');
    this.creatingThreads++;
    let thread: Thread;
    try {
      const result: any = await this.transport.request('thread/start', { cwd }, true);
      try {
        thread = this.sanitize(result?.thread ?? result);
        if (thread.cwd !== cwd) throw new Error('Daemon returned a different working directory for the new conversation');
      } catch (error) {
        throw new PocketError('outcome-unknown', `New conversation creation outcome is unknown: ${error instanceof Error ? error.message : 'invalid daemon response'}`);
      }
      // thread/start already owns this subscription; don't resume before the
      // first message persists. Keep its known identity if that message fails.
      this.attached.set(thread.id, Promise.resolve());
    } finally { this.creatingThreads--; }
    return thread;
  }

  async createSession(cwd: string, text: string, clientSubmissionId: string, options?: TurnOptions): Promise<{ thread: Thread; submission: Submission }> {
    const thread = await this.startSession(cwd);
    try {
      const submission = await this.send(thread.id, text, clientSubmissionId, [], undefined, undefined, options);
      return { thread, submission };
    } catch (error) {
      // The thread identity is authoritative even when local preflight rejects
      // the first message. Keep it attached and expose the failed submission.
      return { thread, submission: { id: clientSubmissionId, threadId: thread.id, state: 'failed', message: error instanceof PocketError ? error.message : 'Initial submission failed' } };
    }
  }
  async acquire(id: string) {
    await this.attach(id); this.leases.set(id, (this.leases.get(id) ?? 0) + 1);
    let released = false;
    return () => { if (!released) { released = true; const count = (this.leases.get(id) ?? 1) - 1; count ? this.leases.set(id, count) : this.leases.delete(id); } };
    // Retain bounded daemon subscriptions until app shutdown. Never unsubscribe/unload on browser leave.
  }
  private async hasNoMaterializedTurns(id: string): Promise<boolean> {
    try {
      const turns = await this.transport.request<{ data: unknown[] }>('thread/turns/list', {
        threadId: id, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded',
      });
      return Array.isArray(turns.data) && turns.data.length === 0;
    } catch (error) {
      if (error instanceof PocketError && error.code === 'rpc' &&
          error.message === `thread ${id} is not materialized yet; thread/turns/list is unavailable before first user message`) return true;
      throw error;
    }
  }

  private async itemHistoryPage(id: string, cursor?: string): Promise<Page> {
    try {
      return await this.transport.request<Page>('thread/items/list', {
        threadId: id, cursor: cursor ?? null, limit: 50, sortDirection: 'desc',
      });
    } catch (error) {
      if (cursor || !(error instanceof PocketError) || error.code !== 'rpc' ||
          error.message !== 'thread/items/list is not supported yet') throw error;

      // Distinguish a fresh draft from a store that can't read existing history.
      if (await this.hasNoMaterializedTurns(id)) return { data: [], nextCursor: null };
      throw error;
    }
  }

  async history(id: string, cursor?: string): Promise<Page & { thread: Thread; sequence: number; blocked: boolean; question: QuestionTarget | null; activeCompaction?: ActiveCompaction; activeRateLimitRetry?: ActiveRateLimitRetry; continuousMode?: boolean }> {
    await this.attach(id);
    const { itemsCursor, newerBoundary, checkpoint } = this.historyCursor(cursor);
    const page = await this.itemHistoryPage(id, itemsCursor);
    if (!Array.isArray(page.data) || page.data.length > 50 || page.data.some(e => !e.turnId || !e.item?.id)) throw new PocketError('incompatible', 'Bounded item history unsupported by this daemon');
    // Keep sequence conservative: SSE hydration buffers are reconciled by item IDs.
    const recent = cursor ? await this.itemHistoryPage(id) : page;
    const data = [...page.data].reverse().map(entry => {
      if (entry.item.type !== 'imageGeneration') return entry;
      // Keep the activity/status, but don't transfer the tool's embedded image
      // bytes to every browser. Generated-image previews aren't supported here.
      const { result: _result, ...summary } = entry.item as Entry['item'] & { result?: unknown };
      return { ...entry, item: summary };
    });
    const oldest = data[0]?.turnId;
    const [metadata, { latest, window, aligned, nextCheckpoint }, latestPage] = await Promise.all([
      this.readMetadata(id),
      this.historyTurns(id, oldest, !!page.nextCursor, newerBoundary, checkpoint),
      checkpoint ? this.turnHeaders(id, 1) : undefined,
    ]);
    const thread = this.withLatest(metadata, latestPage?.data[0] ?? latest);
    const live = cursor ? undefined : this.streamingReplies.get(id);
    if (live?.item.text) {
      const index = data.findIndex(entry => entry.turnId === live.turnId && entry.item.id === live.item.id);
      if (index === -1) data.push({ ...live, item: { ...live.item } });
      else if (live.item.text.startsWith(data[index].item.text ?? '')) {
        data[index] = { ...data[index], item: { ...data[index].item, text: live.item.text } };
      }
    }
    const activeCompaction = cursor ? undefined : this.activeCompactions.get(id);
    const activeRetry = cursor ? undefined : this.activeRateLimitRetries.get(id);
    const activeRateLimitRetry = activeRetry && thread.latestTurn?.id === activeRetry.turnId && thread.latestTurn.status === 'inProgress'
      ? activeRetry : undefined;
    const turns = new Map(window.map(turn => [turn.id, this.withTurnOutcome(id, turn)]));
    const itemTurns = new Set(data.map(entry => entry.turnId));
    if (!aligned || (cursor && !newerBoundary)) {
      // Older raw item cursors have no turn boundary. Only put outcomes next
      // to turns known to be on the page.
      for (const turnId of turns.keys()) if (!itemTurns.has(turnId)) turns.delete(turnId);
    }
    if (newerBoundary) turns.delete(newerBoundary);
    for (const turnId of itemTurns) {
      const outcome = this.liveTurnOutcomes.get(id + '/' + turnId);
      if (turnId !== newerBoundary && !turns.has(turnId) && outcome) turns.set(turnId, outcome);
    }
    const hasOutcome = (turn?: NonNullable<Thread['latestTurn']>): turn is NonNullable<Thread['latestTurn']> =>
      turn?.status === 'failed' || turn?.status === 'interrupted';
    if (!cursor && hasOutcome(thread.latestTurn) && !turns.has(thread.latestTurn.id)) turns.set(thread.latestTurn.id, thread.latestTurn);
    const order = new Map([...window].reverse().map(({ id }, index) => [id, index]));
    const outcomesWithoutItems = [...turns.values()].reverse().filter(turn => hasOutcome(turn) && !itemTurns.has(turn.id));
    const history: Entry[] = [];
    let index = 0;
    const addOutcome = ({ id: turnId, status, error: message }: NonNullable<Thread['latestTurn']>) => {
      const stopped = status === 'interrupted';
      history.push({ turnId, item: stopped ? { id: 'pocket:turn-stopped', type: 'turnStopped', status }
        : { id: 'pocket:turn-failure', type: 'turnFailure', status, ...(message !== undefined && { text: message }) } });
    };
    for (const [position, entry] of data.entries()) {
      while (index < outcomesWithoutItems.length && (order.get(outcomesWithoutItems[index].id) ?? Infinity) < (order.get(entry.turnId) ?? -1)) addOutcome(outcomesWithoutItems[index++]);
      history.push(entry);
      const turn = turns.get(entry.turnId);
      if (hasOutcome(turn) && data[position + 1]?.turnId !== turn.id) addOutcome(turn);
    }
    while (index < outcomesWithoutItems.length) addOutcome(outcomesWithoutItems[index++]);
    const nextCursor = page.nextCursor && oldest
      ? 'pocket:' + Buffer.from(JSON.stringify(nextCheckpoint ? [page.nextCursor, oldest, nextCheckpoint] : [page.nextCursor, oldest])).toString('base64url') : page.nextCursor;
    return { data: history, nextCursor, thread, sequence: this.sequence, blocked: !!this.blocked.get(id)?.size, question: this.pendingQuestion(id, recent.data), ...(activeCompaction && { activeCompaction }), ...(activeRateLimitRetry && { activeRateLimitRetry }), ...(!cursor && { continuousMode: !!this.continuousMode(id) }) };
  }

  private finish(record: Submission, status: string) {
    record.state = status === 'completed' ? 'completed' : 'failed';
    record.message = status === 'completed' ? 'Completed' : `Turn ended: ${status}`;
  }
  private prune() {
    for (const [id, entry] of this.submissions) if (entry.record.state !== 'sending' && Date.now() - entry.createdAt > 3_600_000) this.submissions.delete(id);
    for (const [key, id] of this.questionClaims) if (!this.submissions.has(id)) this.questionClaims.delete(key);
  }
  async interrupt(id: string, turnId: string): Promise<void> {
    if (!this.validId(turnId)) throw new PocketError('input', 'A turn ID is required to stop a response');
    const mode = this.continuousModes.get(id);
    if (mode && (!mode.startedTurn || mode.startedTurn === turnId)) mode.stoppedTurn = turnId;
    const thread = await this.read(id);
    if (thread.status.type !== 'active' || thread.latestTurn?.status !== 'inProgress' || thread.latestTurn.id !== turnId) {
      throw new PocketError('conflict', 'This turn has already ended or changed.');
    }
    const key = `${id}/${turnId}`;
    const pending = this.interrupts.get(key);
    if (pending) { await pending; return; }
    const request = this.transport.request('turn/interrupt', { threadId: id, turnId }, true);
    this.interrupts.set(key, request);
    try { await request; } finally { this.interrupts.delete(key); }
  }
  async send(id: string, text: string, clientSubmissionId: string, images: string[] = [], question?: QuestionTarget, expectedTurnId?: string, rawOptions?: TurnOptions, skills: { name: string; path: string }[] = [], retry?: AutomaticRetry): Promise<Submission> {
    if (typeof text !== 'string' || (!text.trim() && !images.length) || images.length > 4 || images.some(path => typeof path !== 'string' || !path.startsWith('/')) || Buffer.byteLength(text) > 64 * 1024 || typeof clientSubmissionId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(clientSubmissionId)) throw new PocketError('input', 'Invalid message or submission ID');
    if (question !== undefined && (!question || !this.validId(question.itemId) || !this.validId(question.turnId))) throw new PocketError('input', 'Invalid question target');
    if (expectedTurnId !== undefined && (!this.validId(expectedTurnId) || (question && question.turnId !== expectedTurnId))) throw new PocketError('input', 'Invalid active turn target');
    const options = parseTurnOptions(rawOptions);
    const targetTurnId = expectedTurnId ?? question?.turnId;
    if (targetTurnId && options) throw new PocketError('input', 'Model, reasoning and permissions can only be changed when starting the next turn');
    this.prune();
    const hash = createHash('sha256').update(JSON.stringify([id, text, images, question ?? null, expectedTurnId ?? null, options ?? null, skills])).digest('hex');
    const existing = this.submissions.get(clientSubmissionId);
    if (existing) {
      if (existing.hash !== hash) throw new PocketError('conflict', 'Submission ID already belongs to a different message');
      return { ...existing.record };
    }
    if (this.sending.has(id) || [...this.submissions.values()].some(e => e.record.threadId === id && (['sending', 'outcome-unknown'].includes(e.record.state) || (e.record.state === 'accepted' && (!targetTurnId || e.record.turnId !== targetTurnId))))) throw new PocketError('busy', 'A submission is pending or has an unknown outcome. Check its status before sending again.');
    if (this.submissions.size >= 1000) throw new PocketError('capacity', 'Submission ledger full; retained outcomes expire after one hour');
    const record: Submission = { id: clientSubmissionId, threadId: id, state: 'sending' };
    this.submissions.set(clientSubmissionId, { record, hash, createdAt: Date.now() });
    this.sending.add(id);
    let dispatched = false;
    try {
      await this.attach(id);
      if (retry && this.pendingQuestion(id, (await this.itemHistoryPage(id)).data)) {
        throw new PocketError('busy', 'Conversation is waiting for an answer');
      }
      const thread = retry ? await this.readFailedTurn(id, retry, [0]) : await this.read(id);
      const [overrides, selectedSkills] = await Promise.all([this.resolveTurnOptions(options, thread.model), this.skillInputs(id, skills)]);
      if (this.blocked.get(id)?.size) throw new PocketError('busy', 'Conversation needs action in Codex CLI');
      if (retry && !this.canRetryTurn(id, retry)) {
        throw new PocketError('conflict', 'Continuous mode or the failed turn changed');
      }
      if (question) {
        const page: Page = await this.transport.request('thread/items/list', { threadId: id, cursor: null, limit: 50, sortDirection: 'desc' });
        const pending = this.pendingQuestion(id, page.data);
        if (!pending || pending.itemId !== question.itemId || pending.turnId !== question.turnId) throw new PocketError('conflict', 'Question was answered or is no longer available. Refresh the conversation.');
      }
      if (expectedTurnId && (thread.status.type !== 'active' || thread.latestTurn?.id !== expectedTurnId || thread.latestTurn.status !== 'inProgress')) throw new PocketError('conflict', 'The active turn changed or finished. Refresh and send again.');
      const steering = thread.status.type === 'active' && targetTurnId && thread.latestTurn?.id === targetTurnId && thread.latestTurn.status === 'inProgress';
      if ((!['idle', 'systemError'].includes(thread.status.type) || thread.latestTurn?.status === 'inProgress') && !steering) throw new PocketError('busy', 'Conversation is busy. Refresh to send a follow-up to the current turn.');
      if (question) this.questionClaims.set(this.questionKey(id, question), clientSubmissionId);
      // User-approved single-device assumption: this is an observation, not an atomic CLI lock.
      dispatched = true;
      const result = await this.transport.request(steering ? 'turn/steer' : 'turn/start', {
        threadId: id, clientUserMessageId: clientSubmissionId, ...(steering ? { expectedTurnId: targetTurnId } : overrides),
        input: [...(text.length ? [{ type: 'text', text, text_elements: [] }] : []), ...images.map(path => ({ type: 'localImage', path })), ...selectedSkills],
      }, true);
      const acceptedTurnId = steering ? result.turnId : result.turn?.id;
      if (typeof acceptedTurnId !== 'string' || (steering && acceptedTurnId !== targetTurnId)) throw new PocketError('outcome-unknown', 'Daemon response lacks a turn ID; check status before sending again');
      record.turnId = acceptedTurnId; record.state = 'accepted'; record.message = 'Accepted';
      if (!this.attached.has(id)) void this.attach(id).catch(() => { /* The next history request retries after persistence. */ });
      const terminal = this.terminal.get(`${id}/${record.turnId}`);
      if (terminal) this.finish(record, terminal);
    } catch (error) {
      const ambiguous = dispatched && (!(error instanceof PocketError) || error.code === 'outcome-unknown');
      record.state = ambiguous ? 'outcome-unknown' : 'failed';
      record.message = ambiguous ? 'Outcome unknown. Check status; do not resend. If still unknown, review this conversation in Codex CLI.' : error instanceof PocketError ? error.message : 'Submission failed';
      if (question && !ambiguous && this.questionClaims.get(this.questionKey(id, question)) === clientSubmissionId) this.questionClaims.delete(this.questionKey(id, question));
      if (!dispatched) throw error;
    } finally { this.sending.delete(id); }
    return { ...record };
  }
  outstanding() {
    this.prune();
    return [...this.submissions.values()].filter(e => ['sending', 'accepted', 'outcome-unknown'].includes(e.record.state)).map(e => ({ ...e.record }));
  }
  async submission(id: string): Promise<Submission> {
    this.prune();
    const entry = this.submissions.get(id);
    if (!entry) throw new PocketError('not-found', 'Submission not retained. After a restart or one hour, check Codex CLI before resending.');
    const { record } = entry;
    if (!['outcome-unknown', 'accepted'].includes(record.state) || this.transport.state !== 'connected') return { ...record };
    if (this.reconciling.has(id)) return this.reconciling.get(id)!;
    const work = (async () => {
      try {
        await this.assertLoaded(record.threadId);
        if (!record.turnId) {
          let cursor: string | null = null;
          for (let i = 0; i < 4; i++) {
            const page: Page = await this.transport.request('thread/items/list', { threadId: record.threadId, cursor, limit: 50, sortDirection: 'desc' });
            // clientId is the protocol's correlation field, never text equality.
            const matched = page.data.find(e => e.item.type === 'userMessage' && e.item.clientId === id);
            if (matched) { record.turnId = matched.turnId; record.state = 'accepted'; record.message = 'Accepted (recovered from history)'; break; }
            cursor = page.nextCursor; if (!cursor) break;
          }
        }
        if (record.turnId) {
          const terminal = this.terminal.get(`${record.threadId}/${record.turnId}`);
          if (terminal) this.finish(record, terminal);
          else {
            const page = await this.transport.request('thread/turns/list', { threadId: record.threadId, limit: 50, sortDirection: 'desc', itemsView: 'notLoaded' });
            const turn = page.data.find((turn: any) => turn.id === record.turnId);
            if (turn && ['completed', 'failed', 'interrupted'].includes(turn.status)) this.finish(record, turn.status);
          }
        }
      } catch { /* Absence or a read failure cannot establish non-acceptance. Never retry. */ }
      return { ...record };
    })();
    this.reconciling.set(id, work);
    try { return await work; } finally { this.reconciling.delete(id); }
  }
  close() { this.transport.close(); this.removeAllListeners(); }
}
