import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, renameSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { getIronSession } from 'iron-session';
import { PocketError } from '../daemon/types.js';

interface AccessRecord { id: string; expires: number; tokenHash?: string }
interface PairingRecord { hash: string; expires: number }
interface AccessState {
  password: string;
  pairing?: PairingRecord;
  mobilePairings?: PairingRecord[];
  sessions: AccessRecord[];
}
const digest = (value: string) => createHash('sha256').update(value).digest();
const lifetime = 30 * 24 * 3600;
const renewalInterval = 60 * 60 * 1000;
const pairingLifetime = 10 * 60_000;
function newPairing() {
  const code = randomBytes(12).toString('hex').match(/.{4}/g)!.join('-');
  const expires = Date.now() + pairingLifetime;
  return { code, record: { hash: digest(code).toString('hex'), expires } };
}
/** iron-session owns cookie encryption/signing. This store adds single-use pairing and revocation. */
export class AccessControl {
  private attempts = 0;
  private attemptWindow = 0;
  readonly stateFile: string;
  constructor(readonly directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const directoryStat = statSync(directory);
    if ((directoryStat.mode & 0o077) || directoryStat.uid !== process.getuid?.()) throw new Error('Access directory must be owned by this user with mode 0700');
    this.stateFile = join(directory, 'state.json');
    if (!existsSync(this.stateFile)) {
      try { writeFileSync(this.stateFile, JSON.stringify({ password: randomBytes(32).toString('hex'), sessions: [] }), { mode: 0o600, flag: 'wx' }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    this.load();
  }
  private load(): AccessState {
    const stat = statSync(this.stateFile);
    if ((stat.mode & 0o077) || stat.uid !== process.getuid?.()) throw new Error('Access state must be owned by this user with mode 0600');
    const state = JSON.parse(readFileSync(this.stateFile, 'utf8')) as AccessState;
    if (typeof state.password !== 'string' || state.password.length < 32 || !Array.isArray(state.sessions)) throw new Error('Invalid access state');
    return state;
  }
  private save(state: AccessState) {
    const temporary = `${this.stateFile}.${randomBytes(8).toString('hex')}.tmp`;
    writeFileSync(temporary, JSON.stringify(state), { mode: 0o600, flag: 'wx' }); renameSync(temporary, this.stateFile);
  }
  pairingCode(revoke = false) {
    const state = this.load();
    if (revoke) {
      state.sessions = [];
      state.mobilePairings = [];
    }
    const { code, record } = newPairing();
    state.pairing = record;
    this.save(state);
    writeFileSync(join(this.directory, 'pairing-code'), code + '\n', { mode: 0o600 });
    return code;
  }
  issueMobilePairing() {
    const state = this.load();
    const { code, record } = newPairing();
    const active = (state.mobilePairings ?? []).filter(pairing => pairing.expires > Date.now());
    if (active.length >= 32) throw new PocketError('capacity', 'Too many unexpired Android pairing codes. Try again after an older code expires.');
    state.mobilePairings = [...active, record];
    this.save(state);
    return { code, expiresAt: record.expires };
  }
  private async session(req: IncomingMessage, res: ServerResponse, origin: string) {
    return getIronSession<{ id: string; renewedAt?: number }>(req, res, {
      password: this.load().password,
      cookieName: origin.startsWith('https:') ? '__Host-codex-pocket' : 'codex-pocket-local',
      ttl: lifetime,
      cookieOptions: { secure: origin.startsWith('https:'), httpOnly: true, sameSite: 'strict', path: '/' },
    });
  }
  isValid(id: string | undefined) {
    try { return !!id && this.load().sessions.some(s => s.id === id && s.expires > Date.now()); } catch { return false; }
  }
  async authenticate(req: IncomingMessage, res: ServerResponse, origin: string) {
    const session = await this.session(req, res, origin);
    // Read after the async unseal so a concurrent logout/revoke cannot be revived.
    const state = this.load(), now = Date.now();
    const record = state.sessions.find(s => !s.tokenHash && s.id === session.id && s.expires > now);
    if (!record) return undefined;
    // Refresh both the server expiry and sealed browser cookie at most hourly.
    // Legacy seven-day cookies have no timestamp and upgrade on their next use.
    if (!Number.isFinite(session.renewedAt) || session.renewedAt! > now || now - session.renewedAt! >= renewalInterval) {
      record.expires = now + lifetime * 1000;
      session.renewedAt = now;
      this.save(state);
      await session.save();
    }
    return session.id;
  }
  private consumePairing(code: unknown, mobile = false) {
    if (Date.now() - this.attemptWindow > 60_000) { this.attemptWindow = Date.now(); this.attempts = 0; }
    if (++this.attempts > 10) throw new PocketError('rate-limit', 'Too many pairing attempts. Wait one minute.');
    const state = this.load();
    const supplied = typeof code === 'string' && code.length <= 100 ? code.trim().toLowerCase() : '';
    const now = Date.now();
    const hash = digest(supplied);
    const matches = (pairing: PairingRecord) => pairing.expires > now &&
      timingSafeEqual(hash, Buffer.from(pairing.hash, 'hex'));
    if (state.pairing && matches(state.pairing)) {
      state.pairing = undefined;
      return state;
    }
    const mobilePairings = (state.mobilePairings ?? []).filter(pairing => pairing.expires > now);
    if (mobile && mobilePairings.some(matches)) {
      state.mobilePairings = mobilePairings.filter(pairing => !matches(pairing));
      return state;
    }
    throw new PocketError('unauthorized', 'Pairing code is invalid, expired or already used. Generate a new code.');
  }
  private addSession(state: AccessState, record: AccessRecord, now: number) {
    state.sessions = state.sessions.filter(s => s.expires > now);
    if (state.sessions.length >= 32) state.sessions.shift();
    state.sessions.push(record);
    this.save(state);
  }
  async pair(req: IncomingMessage, res: ServerResponse, origin: string, code: unknown) {
    const session = await this.session(req, res, origin);
    // Consume the one-time code and save the session without yielding between them.
    const state = this.consumePairing(code);
    session.id = randomBytes(24).toString('hex');
    session.renewedAt = Date.now();
    this.addSession(state, { id: session.id, expires: session.renewedAt + lifetime * 1000 }, session.renewedAt);
    await session.save();
  }
  pairDevice(code: unknown) {
    const state = this.consumePairing(code, true);
    const token = randomBytes(32).toString('hex');
    const now = Date.now();
    const expires = now + lifetime * 1000;
    this.addSession(state, { id: randomBytes(24).toString('hex'), expires, tokenHash: digest(token).toString('hex') }, now);
    return { token, expires };
  }
  authenticateDevice(authorization: string | undefined) {
    const token = /^Bearer ([0-9a-f]{64})$/.exec(authorization ?? '')?.[1];
    if (!token) return undefined;
    const tokenHash = digest(token).toString('hex');
    return this.load().sessions.find(s => s.tokenHash === tokenHash && s.expires > Date.now())?.id;
  }
  revokeDevice(id: string) {
    const state = this.load();
    state.sessions = state.sessions.filter(s => !s.tokenHash || s.id !== id);
    this.save(state);
  }
  async logout(req: IncomingMessage, res: ServerResponse, origin: string) {
    const session = await this.session(req, res, origin); const state = this.load();
    state.sessions = state.sessions.filter(s => s.id !== session.id); this.save(state); session.destroy();
  }
}
