import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { PocketError } from '../daemon/types.js';

const runFile = promisify(execFile);
const ripgrep = process.env.POCKET_RG_BIN ?? 'rg';
const maxFileSize = 15 * 1024 * 1024;
const maxDownloadSize = 64 * 1024 * 1024;
export type Payload = Record<string, unknown>;

export function str(value: unknown, label: string, max = 4096): string {
  if (typeof value !== 'string' || !value || value.length > max || value.includes('\0')) {
    throw new PocketError('input', 'Invalid ' + label);
  }
  return value;
}

export function within(root: string, path: string) {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

function outside(): never {
  throw new PocketError('forbidden', 'Path is outside the current workspace');
}

function resolveFilePath(root: string, input: unknown) {
  return resolve(root, str(input ?? '.', 'file path'));
}

function resolveReadPath(root: string, input: unknown) {
  const path = str(input ?? '.', 'file path');
  return path.startsWith('~/') ? resolve(homedir(), path.slice(2)) : resolve(root, path);
}

export async function openWorkspaceDownload(root: string, input: unknown) {
  const path = resolveReadPath(root, input);
  if (!(await stat(path)).isFile()) throw new PocketError('input', 'Choose an ordinary file');
  const fd = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await fd.stat();
    if (!info.isFile()) throw new PocketError('input', 'Choose an ordinary file');
    if (info.size > maxDownloadSize) throw new PocketError('size', 'Download exceeds 64 MiB');
    return { fd, size: info.size };
  } catch (error) {
    await fd.close();
    throw error;
  }
}

export async function workspacePath(root: string, input: unknown, forCreation = false) {
  const path = resolveFilePath(root, input);
  if (!within(root, path)) outside();
  if (forCreation && path !== root) {
    // Resolve the nearest existing parent, including symlinks, before creating.
    let parent = dirname(path);
    for (;;) {
      try { if (!within(root, await realpath(parent))) outside(); break; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === root) throw error;
        // A dangling symlink is not an ordinary missing directory.
        if (await lstat(parent).then(() => true, () => false)) outside();
        parent = dirname(parent);
      }
    }
  }
  try { if (!within(root, await realpath(path))) outside(); }
  catch (error) {
    if (!forCreation || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    if (await lstat(path).then(() => true, () => false)) outside();
  }
  return path;
}

function mode(info: { isDirectory(): boolean; isFile(): boolean }) {
  if (info.isDirectory()) return 'directory';
  if (info.isFile()) return 'file';
  throw new PocketError('input', 'Only ordinary files and directories are supported');
}

function displayPath(root: string, path: string) { return relative(root, path) || '.'; }

function fileEncoding(bytes: Buffer) {
  return bytes.includes(0) || !Buffer.from(bytes.toString('utf8'), 'utf8').equals(bytes) ? 'base64' : 'utf8';
}

async function directoryEntries(path: string) {
  const names = await readdir(path, { withFileTypes: true });
  if (names.length > 10_000) throw new PocketError('size', 'Directory exceeds 10,000 entries');
  const entries = [];
  for (const entry of names) {
    if (!entry.isDirectory() && !entry.isFile() && !entry.isSymbolicLink()) continue;
    const child = resolve(path, entry.name);
    const info = await stat(child).catch(() => undefined);
    if (!info || (!info.isFile() && !info.isDirectory())) continue;
    entries.push({ name: entry.name, type: mode(info), size: info.size, mtime: info.mtimeMs });
  }
  return entries;
}

async function fileData(path: string) {
  if (!(await stat(path)).isFile()) throw new PocketError('input', 'Choose an ordinary file');
  // O_NONBLOCK avoids a renamed FIFO stalling the server. Read at most the size limit.
  const fd = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await fd.stat();
    if (!info.isFile()) throw new PocketError('input', 'Choose an ordinary file');
    if (info.size > maxFileSize) throw new PocketError('size', 'File exceeds 15 MiB');
    const buffer = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await fd.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return buffer.subarray(0, offset);
  } finally { await fd.close(); }
}

export async function fileRequest(root: string, action: string, payload: Payload) {
  if (!['ls', 'stat', 'read', 'write', 'create', 'mkdir', 'rm', 'mv', 'searchFiles', 'grep'].includes(action)) {
    throw new PocketError('not-found', 'Unknown file operation');
  }
  if (action === 'mv') {
    const from = await workspacePath(root, payload.from);
    const to = await workspacePath(root, payload.to, true);
    if (from === root || to === root) outside();
    try { await lstat(to); throw new PocketError('conflict', 'The destination already exists'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    await rename(from, to);
    return { from: displayPath(root, from), to: displayPath(root, to) };
  }
  // A paired device can browse and open host files outside the project.
  // Mutations and recursive search still use the workspace boundary.
  const path = action === 'ls' || action === 'stat' || action === 'read'
    ? resolveReadPath(root, payload.path)
    : await workspacePath(root, payload.path, ['create', 'write', 'mkdir'].includes(action));
  const name = displayPath(root, path);
  switch (action) {
    case 'ls': return { entries: await directoryEntries(path) };
    case 'stat': {
      const info = await stat(path);
      const type = mode(info);
      let isBinary = false;
      if (type === 'file') {
        const fd = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
        try {
          const sample = Buffer.alloc(Math.min(info.size, 4096));
          const { bytesRead } = await fd.read(sample, 0, sample.length, 0);
          isBinary = sample.subarray(0, bytesRead).includes(0);
        } finally { await fd.close(); }
      }
      return { path: name, absolutePath: path, type, size: info.size, mtime: info.mtimeMs, mode: info.mode, isBinary };
    }
    case 'read': {
      const buffer = await fileData(path);
      const encoding = fileEncoding(buffer);
      return { path: name, content: buffer.toString(encoding), encoding, size: buffer.length };
    }
    case 'write':
    case 'create': {
      if (action === 'create' && payload.type === 'directory') { await mkdir(path); return { path: name }; }
      if (action === 'create' && payload.type !== 'file') throw new PocketError('input', 'Invalid file type');
      if (path === root) outside();
      const content = payload.content ?? '';
      if (typeof content !== 'string' || content.length > maxFileSize * 2) throw new PocketError('input', 'Invalid file content');
      const encoding = payload.encoding ?? 'utf8';
      if (encoding !== 'utf8' && encoding !== 'base64') throw new PocketError('input', 'Invalid file encoding');
      const buffer = Buffer.from(content, encoding);
      if (buffer.length > maxFileSize) throw new PocketError('size', 'File exceeds 15 MiB');
      const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK;
      const fd = await open(path, flags | (action === 'create' ? constants.O_EXCL : 0), 0o600);
      try {
        if (!(await fd.stat()).isFile()) throw new PocketError('input', 'Choose an ordinary file');
        await fd.truncate();
        await fd.writeFile(buffer);
      } finally { await fd.close(); }
      return { path: name };
    }
    case 'mkdir': await mkdir(path, { recursive: payload.recursive === true }); return { path: name };
    case 'rm': {
      if (path === root) outside();
      await rm(path, { recursive: payload.recursive === true });
      return { path: name };
    }
    case 'searchFiles': {
      const query = str(payload.query, 'search query', 256).toLowerCase();
      const count = Math.min(200, Math.max(1, Number(payload.maxResults) || 10));
      const result = await runFile(ripgrep, ['--files', '-0', '--color=never', '--', '.'], {
        cwd: path, timeout: 10_000, maxBuffer: 8 * 1024 * 1024,
      }).catch(error => { if (error.code === 1) return { stdout: '' }; throw error; });
      const files = result.stdout.split('\0').filter(file => file && file.toLowerCase().includes(query)).slice(0, count);
      return { files: files.map(file => ({ path: displayPath(root, resolve(path, file)) })) };
    }
    case 'grep': {
      const pattern = str(payload.pattern, 'search pattern', 256);
      const directory = (await stat(path)).isDirectory();
      const base = directory ? path : dirname(path);
      const result = await runFile(ripgrep, ['--json', '--color=never', ...(payload.caseSensitive === false ? ['-i'] : []),
        '-e', pattern, '--', directory ? '.' : './' + basename(path)], {
        cwd: base, timeout: 10_000, maxBuffer: 4 * 1024 * 1024,
      }).catch(error => { if (error.code === 1) return { stdout: '' }; throw error; });
      const count = Math.min(200, Math.max(1, Number(payload.maxResults) || 100));
      const matches = [];
      for (const line of result.stdout.split('\n')) {
        if (!line) continue;
        const { type, data } = JSON.parse(line);
        if (type !== 'match' || typeof data.path?.text !== 'string') continue;
        matches.push({ file: displayPath(root, resolve(base, data.path.text)), line: data.line_number,
          content: String(data.lines?.text ?? '').slice(0, 2048).replace(/\r?\n$/, '') });
        if (matches.length >= count) break;
      }
      return { matches };
    }
  }
}
