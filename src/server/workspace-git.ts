import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { PocketError } from '../daemon/types.js';
import { str, type Payload } from './workspace-files.js';
import { isAbsolute, normalize } from 'node:path';

const exec = promisify(execFile);
const mutating = new Set(['stage', 'unstage', 'commit', 'checkout', 'deleteBranch', 'pull', 'push', 'discard']);
const writing = new Set<string>();

export async function gitRoot(cwd: string): Promise<string | undefined> {
  const result = await exec('git', ['--no-pager', 'rev-parse', '--show-toplevel'], {
    cwd, timeout: 3000, maxBuffer: 32 * 1024,
  }).catch(() => undefined);
  return result?.stdout.replace(/\r?\n$/, '') || undefined;
}

export async function gitRequest(root: string, action: string, input: Payload) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_LITERAL_PATHSPECS: '1' };
  const run = (cwd: string, args: string[]) => exec('git', ['--no-pager', ...args], {
    cwd, env, timeout: 90_000, maxBuffer: 4 * 1024 * 1024,
  });
  const cwd = await gitRoot(root);
  if (!cwd) throw new PocketError('not-found', 'The current workspace is not a Git repository');
  const git = async (...args: string[]) => {
    try { return (await run(cwd, args)).stdout; }
    catch (error) {
      const failure = error as { stderr?: string; killed?: boolean; code?: string };
      const details = failure.stderr?.trim().slice(-3000);
      const message = failure.killed ? 'Git command timed out. Refresh the repository before retrying.' :
        details || (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'Git output exceeded 4 MiB' : 'Git command failed');
      throw new PocketError('git', message);
    }
  };
  const currentBranch = async () => (await git('branch', '--show-current')).trim();
  const pathspec = (value: unknown) => {
    const name = str(value, 'Git path');
    if (isAbsolute(name) || normalize(name).split('/')[0] === '..') throw new PocketError('input', 'Invalid repository path');
    return name;
  };
  const paths = () => {
    if (!Array.isArray(input.paths) || input.paths.length === 0 || input.paths.length > 10_000) throw new PocketError('input', 'Select one or more paths');
    return input.paths.map(pathspec);
  };
  const branchName = async () => {
    const name = str(input.branch, 'branch name', 256);
    if (name.startsWith('-') || name === 'HEAD' || !/^[^\x00-\x20~^:?*\\[\]\\]+$/.test(name)) {
      throw new PocketError('input', 'Invalid branch name');
    }
    // Validate the exact ref. --branch also expands @{-1}, which is not a branch name.
    await git('check-ref-format', 'refs/heads/' + name);
    return name;
  };
  const write = mutating.has(action);
  if (write && writing.has(cwd)) throw new PocketError('busy', 'Another Git operation is in progress');
  if (write) writing.add(cwd);
  try {
    switch (action) {
      case 'status': {
        const [branch, status, counts] = await Promise.all([
          currentBranch(), git('status', '--porcelain=v1', '-z', '-uall'),
          git('rev-list', '--left-right', '--count', '@{u}...HEAD').catch(() => ''),
        ]);
        const [behind = 0, ahead = 0] = counts.trim().split(/\s+/).map(value => Number(value) || 0);
        const staged = [], unstaged = [], untracked = [];
        const records = status.split('\0');
        for (let index = 0; index < records.length; index++) {
          const row = records[index];
          if (!row) continue;
          const [a, b] = row;
          const path = row.slice(3);
          if (a === 'R' || a === 'C' || b === 'R' || b === 'C') index++;
          if (a === '?' && b === '?') untracked.push(path);
          else {
            if (a !== ' ') staged.push({ path, status: a });
            if (b !== ' ') unstaged.push({ path, status: b });
          }
        }
        return { branch, ahead, behind, staged, unstaged, untracked };
      }
      case 'branches': {
        const [current, branches] = await Promise.all([currentBranch(), git('for-each-ref', '--format=%(refname:short)', 'refs/heads/')]);
        return { current, branches: branches.split('\n').filter(Boolean) };
      }
      case 'log': {
        if (!await git('rev-parse', '--verify', 'HEAD').catch(() => '')) return { commits: [] };
        const limit = Math.min(1000, Math.max(1, Number(input.limit) || 20));
        const rows = (await git('log', '-z', '--format=%H%x00%s%x00%an%x00%at', '-n', String(Math.trunc(limit)))).split('\0');
        const commits = [];
        for (let index = 0; index + 3 < rows.length; index += 4) {
          const [fullHash, message, author, timestamp] = rows.slice(index, index + 4);
          commits.push({ hash: fullHash.slice(0, 7), fullHash, message, author, date: Number(timestamp) * 1000 });
        }
        return { commits };
      }
      case 'commitDetails': {
        const hash = str(input.hash, 'commit hash', 64);
        if (!/^[0-9a-f]{4,64}$/i.test(hash)) throw new PocketError('input', 'Invalid commit hash');
        const [header, names, diff] = await Promise.all([
          git('show', '-s', '--format=%H%x00%s%x00%an%x00%at', hash, '--'),
          git('diff-tree', '--root', '--no-commit-id', '-r', '-M', '--name-status', '-z', hash, '--'),
          git('show', '--no-ext-diff', '--format=', '--patch', hash, '--'),
        ]);
        const [fullHash, message, author, timestamp] = header.trimEnd().split('\0');
        const records = names.split('\0');
        const files = [];
        for (let index = 0; index < records.length && records[index];) {
          const status = records[index++];
          if (status.startsWith('R') || status.startsWith('C')) index++;
          const path = records[index++];
          if (path) files.push({ path, status });
        }
        // Git emits name-status entries and patches in repository order.
        const headers = [...diff.matchAll(/^diff --git /gm)].map(match => match.index);
        const pairs = headers.length === files.length ? files.map(({ path }, index) => [
          path, diff.slice(headers[index], headers[index + 1]),
        ]) : [];
        return { commit: { hash: fullHash.slice(0,7), fullHash, message, author, date: Number(timestamp) * 1000 },
          files, diff, fileDiffs: Object.fromEntries(pairs) };
      }
      case 'diff': return { diff: await git('diff', '--no-ext-diff', ...(input.staged === true ? ['--staged'] : []),
        '--', ...(input.path === undefined ? [] : [pathspec(input.path)])) };
      case 'stage': await git('add', '--', ...paths()); return {};
      case 'unstage': {
        const target = paths();
        if (await git('rev-parse', '--verify', 'HEAD').catch(() => '')) await git('restore', '--staged', '--', ...target);
        else await git('rm', '--cached', '-r', '--', ...target);
        return {};
      }
      case 'commit': {
        const message = str(input.message, 'commit message', 16_384);
        await git('commit', '-m', message);
        return { hash: (await git('rev-parse', '--short', 'HEAD')).trim(), message };
      }
      case 'checkout': {
        const branch = await branchName();
        await git('switch', ...(input.create === true ? ['-c', branch] : ['--', branch]));
        return { branch };
      }
      case 'deleteBranch': {
        const branch = await branchName();
        await git('branch', '-d', '--', branch);
        return { branch };
      }
      case 'pull': {
        const strategy = input.strategy;
        if (strategy !== undefined && strategy !== 'merge' && strategy !== 'rebase' && strategy !== 'ff-only') throw new PocketError('input', 'Unknown pull strategy');
        return { success: true, summary: (await git('pull', ...(strategy ? [strategy === 'merge' ? '--no-rebase' : '--' + strategy] : []))).trim() };
      }
      case 'push': {
        const force = input.force;
        if (force !== undefined && force !== 'force' && force !== 'force-with-lease') throw new PocketError('input', 'Unknown push mode');
        const branch = input.setUpstream === true ? await currentBranch() : '';
        if (input.setUpstream === true && !branch) throw new PocketError('input', 'Check out a branch before setting its upstream');
        await git('push', ...(force ? ['--' + force] : []), ...(branch ? ['-u', 'origin', 'refs/heads/' + branch] : []));
        return { success: true };
      }
      case 'discard': {
        const targets = input.all === true ? ['.'] : paths();
        const tracked = (await git('ls-files', '-z', '--', ...targets)).split('\0').filter(Boolean);
        if (tracked.length) await git('restore', '--worktree', '--', ...tracked);
        await git('clean', '-fd', '--', ...targets);
        return {};
      }
      default: throw new PocketError('not-found', 'Unknown Git operation');
    }
  } finally {
    if (write) writing.delete(cwd);
  }
}
