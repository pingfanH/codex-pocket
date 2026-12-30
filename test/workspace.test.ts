import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, symlink, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { AccessControl } from '../src/server/access.js';
import { createApp } from '../src/server/app.js';
import { DaemonAdapter } from '../src/daemon/adapter.js';
import { Transport } from '../src/daemon/transport.js';
import { mockDaemon } from './mock.js';

test('mobile workspace binds file, Git and terminal operations to authenticated devices', async t => {
  const mock = await mockDaemon();
  const repo = join(mock.directory, 'project');
  const nested = join(repo, 'nested');
  const external = join(mock.directory, 'outside');
  const externalFile = join(external, 'note.txt');
  await Promise.all([mkdir(nested, { recursive: true }), mkdir(external)]);
  await writeFile(externalFile, 'external');
  await symlink(external, join(repo, 'outside-link'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Workspace test');
  git('config', 'user.email', 'workspace-test@example.invalid');
  mock.metadata('thread-1', { cwd: nested });
  const adapter = new DaemonAdapter(new Transport(mock.socket));
  await adapter.transport.connect();
  const access = new AccessControl(join(mock.directory, 'access'));
  const binary = process.env.POCKET_TEST_PTY;
  const app = createApp(adapter, 44361, { access, workspace: { defaultRoot: repo, terminalBinary: binary } });
  await new Promise<void>(resolve => app.server.listen(44361, '127.0.0.1', resolve));
  t.after(async () => { await app.close(); await mock.close(); });
  const pair = () => access.pairDevice(access.issueMobilePairing().code).token;
  const token = pair();
  const other = pair();
  const request = (namespace: string, action: string, payload = {}, device = token, threadId = 'thread-1') =>
    fetch(app.origin + '/api/mobile/workspace', { method: 'POST',
      headers: { 'X-Pocket-Client': 'lunel-android', 'Content-Type': 'application/json', ...(device && { Authorization: 'Bearer ' + device }) },
      body: JSON.stringify({ namespace, action, payload, threadId }),
    });
  const ok = async (...args: Parameters<typeof request>) => {
    const response = await request(...args);
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    return result;
  };
  assert.equal((await request('fs', 'ls', {}, '')).status, 401);
  assert.equal((await request('fs', 'read', { path: externalFile }, '')).status, 401);
  assert.equal((await request('fs', 'download', { path: externalFile }, '')).status, 401);
  assert.equal((await request('fs', 'ls', {}, token, 'missing')).status, 404);
  assert.equal((await ok('workspace', 'info')).rootDir, repo);
  assert.equal((await ok('fs', 'stat', { path: externalFile })).type, 'file');
  assert.equal((await ok('fs', 'read', { path: externalFile })).content, 'external');
  const bytes = Buffer.from([0, 1, 128, 255, 13, 10]);
  await writeFile(join(external, 'binary.data'), bytes);
  await writeFile(join(external, 'empty'), '');
  await writeFile(join(repo, 'note.txt'), 'repo');
  await writeFile(join(nested, 'note.txt'), 'cwd');
  const resolved = await ok('fs', 'stat', { path: 'note.txt', relativeTo: 'cwd' });
  assert.equal(resolved.absolutePath, join(nested, 'note.txt'));
  const fromCwd = await request('fs', 'download', { path: resolved.absolutePath });
  assert.equal(fromCwd.status, 200);
  assert.equal(await fromCwd.text(), 'cwd');
  const download = await request('fs', 'download', { path: join(external, 'binary.data') });
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('content-type'), 'application/octet-stream');
  assert.equal(download.headers.get('content-length'), String(bytes.length));
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes);
  const empty = await request('fs', 'download', { path: join(external, 'empty') });
  assert.equal(empty.status, 200);
  assert.equal((await empty.arrayBuffer()).byteLength, 0);
  assert.equal((await request('fs', 'download', { path: external })).status, 400);
  assert.equal((await ok('fs', 'read', { path: '../outside/note.txt' })).content, 'external');
  assert.equal((await ok('fs', 'read', { path: 'outside-link/note.txt' })).content, 'external');
  assert.ok((await ok('fs', 'ls', { path: '..' })).entries.some((row: { name: string }) => row.name === 'outside'));
  assert.ok((await ok('fs', 'ls')).entries.some((row: { name: string }) => row.name === 'outside-link'));
  assert.equal((await request('fs', 'write', { path: externalFile, content: 'no' })).status, 403);
  assert.equal((await request('fs', 'rm', { path: externalFile })).status, 403);
  assert.equal((await request('fs', 'mv', { from: externalFile, to: 'moved.txt' })).status, 403);
  assert.equal((await request('fs', 'write', { path: 'outside-link/new.txt', content: 'no' })).status, 403);
  assert.equal((await request('fs', 'mkdir', { path: 'outside-link/new/nested', recursive: true })).status, 403);
  await ok('fs', 'create', { path: 'subfolder', type: 'directory' });
  await ok('fs', 'write', { path: 'subfolder/有空 格.txt', content: 'hello Pocket' });
  assert.equal((await ok('fs', 'stat', { path: join(repo, 'subfolder/有空 格.txt') })).path, 'subfolder/有空 格.txt');
  assert.equal((await ok('fs', 'read', { path: 'subfolder/有空 格.txt' })).content, 'hello Pocket');
  assert.ok((await ok('fs', 'ls')).entries.some((row: { name: string }) => row.name === 'subfolder'));
  assert.equal((await ok('fs', 'searchFiles', { query: '有空' })).files[0].path, 'subfolder/有空 格.txt');
  assert.equal((await ok('fs', 'grep', { pattern: 'hello Pocket' })).matches[0].line, 1);
  assert.equal((await request('fs', 'rm', { path: '.', recursive: true })).status, 403);
  assert.ok((await ok('git', 'status')).untracked.includes('subfolder/有空 格.txt'));
  assert.equal((await request('git', 'checkout', { branch: '--help' })).status, 400);
  await ok('git', 'stage', { paths: ['subfolder/有空 格.txt'] });
  assert.match((await ok('git', 'diff', { staged: true })).diff, /hello Pocket/);
  const { hash } = await ok('git', 'commit', { message: 'Workspace | test' });
  await ok('fs', 'write', { path: 'subfolder/有空 格.txt', content: 'unsaved changes' });
  assert.equal((await ok('git', 'log')).commits[0].message, 'Workspace | test');
  assert.equal((await ok('git', 'commitDetails', { hash })).files[0].path, 'subfolder/有空 格.txt');
  await ok('git', 'discard', { paths: ['subfolder/有空 格.txt'] });
  assert.equal(await readFile(join(repo, 'subfolder/有空 格.txt'), 'utf8'), 'hello Pocket');
  await ok('git', 'checkout', { branch: 'phone-test', create: true });
  assert.equal((await ok('git', 'branches')).current, 'phone-test');

  if (binary) {
    const { terminalId } = await ok('terminal', 'spawn', { rows: 16, cols: 110 });
    assert.equal((await request('terminal', 'write', { terminalId, data: 'wrong-owner' }, other)).status, 404);
    assert.deepEqual((await ok('terminal', 'read', {}, other)).terminals, []);
    await ok('terminal', 'write', { terminalId, data: 'printf "workspace-%s\\n" "$PWD"\r' });
    let seen = false;
    for (let retry = 0; retry < 30; retry++) {
      await new Promise(resolve => setTimeout(resolve, 100));
      const { terminals } = await ok('terminal', 'read');
      const lines = Object.values(terminals[0]?.frame?.cells ?? {}).map(row =>
        (row as { char: string }[]).map(cell => cell.char).join(''));
      if (lines.some(line => line.trim().startsWith('workspace-' + nested))) { seen = true; break; }
    }
    assert.ok(seen, 'real PTY did not render the expected working directory and output');
    await ok('terminal', 'resize', { terminalId, rows: 20, cols: 80 });
    await ok('terminal', 'kill', { terminalId });
    assert.deepEqual((await ok('terminal', 'read')).terminals, []);
  }
});
