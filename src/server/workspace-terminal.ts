import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import type { AccessControl } from './access.js';
import { PocketError } from '../daemon/types.js';
import { type Payload } from './workspace-files.js';

type Frame = { terminalId: string; cells: Record<string, unknown>; [field: string]: unknown };
type Session = {
  id: string;
  owner: string;
  process: ChildProcessWithoutNullStreams;
  version: number;
  updatedAt: number;
  frame?: Frame;
  code?: number;
  ready: boolean;
};

const aliveFor = 30 * 60_000;

function integer(value: unknown, fallback: number, max: number) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max ? value : fallback;
}

export class WorkspaceTerminals {
  private sessions = new Map<string, Session>();
  private readonly sweep: NodeJS.Timeout;

  constructor(private readonly binary: string, access: AccessControl) {
    this.sweep = setInterval(() => {
      for (const terminal of this.sessions.values()) {
        if (!access.isValid(terminal.owner) || Date.now() - terminal.updatedAt > (terminal.code === undefined ? aliveFor : 90_000)) {
          this.dispose(terminal);
        }
      }
    }, 5000).unref();
  }

  private dispose(terminal: Session) {
    this.sessions.delete(terminal.id);
    if (terminal.code !== undefined) return;
    if (terminal.ready && !terminal.process.stdin.destroyed) {
      terminal.process.stdin.end(JSON.stringify({ cmd: 'kill', id: terminal.id }) + '\n');
      setTimeout(() => terminal.process.kill(), 500).unref();
    } else terminal.process.kill();
  }

  closeOwner(owner: string) {
    for (const terminal of this.sessions.values()) if (terminal.owner === owner) this.dispose(terminal);
  }

  close() {
    clearInterval(this.sweep);
    for (const terminal of this.sessions.values()) this.dispose(terminal);
  }

  async start(owner: string, cwd: string, input: Payload) {
    if (this.sessions.size >= 12 || [...this.sessions.values()].filter(terminal => terminal.owner === owner && terminal.code === undefined).length >= 4) {
      throw new PocketError('capacity', 'Close a terminal before opening another');
    }
    const cols = Math.max(1, integer(input.cols, 80, 240));
    const rows = Math.max(1, integer(input.rows, 24, 100));
    const id = randomUUID();
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !key.startsWith('POCKET_') && key !== 'CODEX_DAEMON_SOCKET' && key !== 'PUBLIC_ORIGIN'));
    const child = spawn(this.binary, [], { cwd, env });
    const terminal: Session = { id, owner, process: child, version: 0, updatedAt: Date.now(), ready: false };
    this.sessions.set(id, terminal);
    child.stderr.resume();
    child.stdin.on('error', () => {});
    const lines = createInterface({ input: child.stdout });
    let rejectSpawn: (error: Error) => void;
    const ready = new Promise<void>((success, reject) => {
      rejectSpawn = reject;
      lines.on('line', line => {
        if (Buffer.byteLength(line) > 3 * 1024 * 1024) return this.dispose(terminal);
        let event;
        try { event = JSON.parse(line); } catch { return; }
        if (event?.id !== id) return;
        if (event.event === 'spawned') {
          terminal.ready = true;
          success();
        } else if (event.event === 'error' && !terminal.ready) {
          reject(new PocketError('terminal', String(event.message || 'Unable to start a terminal').slice(0, 512)));
        } else if (event.event === 'exit') {
          terminal.code = integer(event.code, -1, 255);
          terminal.updatedAt = Date.now();
          terminal.version++;
          child.stdin.end();
        } else if (event.event === 'state' && event.cells) {
          const previous = terminal.frame;
          const sameSize = previous?.cols === event.cols && previous?.rows === event.rows;
          const { event: _event, id: _id, cells, ...fields } = event;
          terminal.frame = { ...fields, terminalId: id, cells: { ...(sameSize && previous?.cells), ...cells } };
          terminal.version++;
        }
      });
    });
    const failed = () => {
      if (!terminal.ready) rejectSpawn(new PocketError('terminal', 'The Lunel terminal helper could not start'));
      if (terminal.code === undefined) {
        terminal.code = -1;
        terminal.updatedAt = Date.now();
        terminal.version++;
      }
    };
    child.once('error', failed);
    child.once('exit', failed);
    const timer = setTimeout(() => rejectSpawn(new PocketError('terminal', 'Terminal startup timed out')), 8000);
    try {
      this.send(terminal, { cmd: 'spawn', id, cols, rows });
      await ready;
      return { terminalId: id };
    } catch (error) {
      this.dispose(terminal);
      throw error;
    } finally { clearTimeout(timer); }
  }

  request(owner: string, action: string, input: Payload) {
    if (action === 'read') {
      const cursors = input.cursors as Record<string, unknown> | undefined;
      const now = Date.now();
      return { terminals: [...this.sessions.values()].filter(terminal => terminal.owner === owner).flatMap(terminal => {
        if (terminal.code === undefined) terminal.updatedAt = now;
        if (cursors?.[terminal.id] === terminal.version) return [];
        return [{ terminalId: terminal.id, version: terminal.version, frame: terminal.frame, code: terminal.code }];
      }) };
    }
    const terminal = typeof input.terminalId === 'string' ? this.sessions.get(input.terminalId) : undefined;
    if (!terminal || terminal.owner !== owner) throw new PocketError('not-found', 'Terminal session is no longer available');
    if (action === 'kill') { this.dispose(terminal); return {}; }
    if (terminal.code !== undefined) throw new PocketError('not-found', 'Terminal has exited');
    terminal.updatedAt = Date.now();
    const id = terminal.id;
    switch (action) {
      case 'write':
        if (typeof input.data !== 'string' || Buffer.byteLength(input.data) > 64 * 1024) throw new PocketError('input', 'Terminal input exceeds 64 KiB');
        this.send(terminal, { cmd: 'write', id, data: input.data });
        break;
      case 'resize':
        this.send(terminal, { cmd: 'resize', id, cols: Math.max(1, integer(input.cols, 80, 240)), rows: Math.max(1, integer(input.rows, 24, 100)) });
        break;
      case 'scroll':
        this.send(terminal, { cmd: 'scroll', id, offset: integer(input.offset, 0, 100_000) });
        break;
      default: throw new PocketError('not-found', 'Unknown terminal operation');
    }
    return {};
  }

  private send(terminal: Session, message: object) {
    const stdin = terminal.process.stdin;
    if (stdin.destroyed || stdin.writableEnded || stdin.writableLength > 256 * 1024) {
      throw new PocketError('terminal', 'Terminal is busy or unavailable');
    }
    stdin.write(JSON.stringify(message) + '\n');
  }
}
