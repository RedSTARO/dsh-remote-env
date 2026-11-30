import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { posix } from 'node:path';
import test from 'node:test';
import { deflateSync } from 'node:zlib';
import { RemoteFiles } from '../plugin/lib/files.js';

const windows = process.platform === 'win32';
const distribution = process.env.DSH_TEST_WSL_DISTRO;
const program = windows ? 'wsl.exe' : 'python3';
const python = windows ? [...(distribution ? ['--distribution', distribution] : []), '--exec', 'python3'] : [];
const probe = spawnSync(program, [...python, '-I', '-c', 'import os,fcntl; assert os.name == "posix"'], {
  stdio: 'ignore', windowsHide: true, timeout: 10_000,
});
const skip = probe.status !== 0 && 'POSIX Python 3 (through WSL on Windows) is unavailable';
const environment = Object.freeze({ kind: 'fixture' });

// Explicit test-only fixture commands; helper source still runs from -c, never from a remote fixture file.
function command(source, args = []) {
  const payload = deflateSync(source).toString('base64');
  return [...python, '-I', '-u', '-c', `import base64,zlib;exec(zlib.decompress(base64.b64decode('${payload}')))`, ...args];
}

function fixtureCommand(source, ...args) {
  const result = spawnSync(program, command(source, args), { windowsHide: true, timeout: 15_000, encoding: 'utf8' });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  return result.stdout.trim();
}

function localTransport(transform = (source) => source) {
  return {
    async open(config, source, { signal }) {
      assert.equal(config, environment);
      const child = spawn(program, command(transform(source)), { signal, windowsHide: true, stdio: 'pipe' });
      await new Promise((resolve, reject) => {
        child.on('error', reject);
        child.once('spawn', resolve);
      });
      return child;
    },
  };
}

const setup = String.raw`
import os, tempfile
from pathlib import Path
base = Path(tempfile.mkdtemp(prefix='dsh-files-test-')).resolve()
root = base / 'work'
root.mkdir()
outside = base / 'work-sibling'
outside.mkdir()
(outside / 'secret.txt').write_text('outside needle\n', encoding='utf-8')
(root / 'safe').mkdir()
(root / 'safe' / 'deep').mkdir()
(root / 'safe' / 'deep' / 'ユニコード.txt').write_bytes('needle α\r\nsecond needle\nthird\rno-final'.encode())
(root / 'safe' / 'a.txt').write_bytes(b'needle a\n')
(root / 'safe' / 'literal [x].txt').write_bytes(b'needle other\n')
(root / 'binary.txt').write_bytes(b'\xff\x00needle')
(root / 'escape').symlink_to(outside, target_is_directory=True)
(root / 'inner').symlink_to(root / 'safe', target_is_directory=True)
(root / 'link.txt').symlink_to(outside / 'secret.txt')
(base / 'alias').symlink_to(root, target_is_directory=True)
os.mkfifo(root / 'fifo')
print(base)
`;

function fixture(t, transport = localTransport()) {
  const base = fixtureCommand(setup);
  assert.match(base, /^\/.*dsh-files-test-[\w-]+$/u);
  t.after(() => fixtureCommand(`import shutil, sys; shutil.rmtree(sys.argv[1])`, base));
  const root = `${base}/work`;
  const outside = `${base}/work-sibling`;
  const files = new RemoteFiles(transport);
  const run = (op, args, opts) => files.run(environment, op, args, { root, ...opts });
  const call = (op, args, opts) => files.run(environment, op, args, opts);
  return { base, root, outside, run, call };
}

const patch = (...lines) => ['*** Begin Patch', ...lines, '*** End Patch', ''].join('\n');

test('trusted browse canonicalizes roots, returns directories only, and defaults to remote home', { skip }, async (t) => {
  const { base, root, call, run } = fixture(t);
  const reply = await call('browse', { path: `${base}/alias` });
  assert.deepEqual(reply, { path: root, directories: [{ name: 'safe', path: `${root}/safe` }], truncated: false });
  const home = fixtureCommand('import os; print(os.path.realpath(os.path.expanduser("~")))');
  assert.equal((await call('browse', { path: '  ' })).path, home);
  const info = await call('stat', { file_path: `${base}/alias` });
  assert.equal(info.kind, 'directory');
  assert.equal(info.path, root);
  assert.equal(typeof info.version, 'string');
  assert.equal((await run('stat', { file_path: 'a.txt' }, { cwd: `${root}/safe` })).path, `${root}/safe/a.txt`);
});

test('root confinement rejects prefix tricks, symlinks, moved root and special files', { skip }, async (t) => {
  const { base, root, outside, run, call } = fixture(t);
  await assert.rejects(call('read', { file_path: `${outside}/secret.txt` }), { code: 'FS_WORKSPACE_REQUIRED' });
  for (const file_path of [`${outside}/secret.txt`, '../work-sibling/secret.txt']) {
    await assert.rejects(run('read', { file_path }), { code: 'FS_OUTSIDE_WORKSPACE' });
  }
  for (const file_path of ['link.txt', 'escape/secret.txt', 'inner/a.txt']) {
    await assert.rejects(run('read', { file_path }), { code: 'FS_SYMLINK' });
    await assert.rejects(run('write', { file_path, content: 'must not replace' }), { code: 'FS_SYMLINK' });
  }
  await assert.rejects(run('read', { file_path: 'fifo' }), { code: 'FS_NOT_REGULAR_FILE' });
  await assert.rejects(run('write', { file_path: 'fifo', content: 'not written' }), { code: 'FS_NOT_REGULAR_FILE' });
  await assert.rejects(run('grep', { pattern: 'needle', path: 'escape' }), { code: 'FS_SYMLINK' });
  await assert.rejects(run('stat', { file_path: 'missing' }), { code: 'FS_ENOENT', errno: 'ENOENT', path: `${root}/missing` });
  await assert.rejects(run('read', { file_path: 'binary.txt' }), { code: 'FS_NOT_UTF8' });
  const secret = fixtureCommand('from pathlib import Path; import sys; print(Path(sys.argv[1]).read_text())', `${outside}/secret.txt`);
  assert.equal(secret, 'outside needle');
  fixtureCommand(`from pathlib import Path; import sys; path=Path(sys.argv[1]); path.rename(path.parent/'old'); path.symlink_to(sys.argv[2], target_is_directory=True)`, root, outside);
  await assert.rejects(run('read', { file_path: 'secret.txt' }), { code: 'FS_ROOT_CHANGED', path: root });
  await assert.rejects(run('stat', { file_path: '.' }, { root: `${base}/alias` }), { code: 'FS_ROOT_CHANGED' });
});

test('reads are versioned UTF-8 pages, preserving original line endings and truncating safely', { skip }, async (t) => {
  const { root, run } = fixture(t);
  const file_path = 'safe/deep/ユニコード.txt';
  const info = await run('stat', { file_path });
  assert.equal(info.kind, 'file');
  assert.deepEqual(await run('read', { file_path, offset: 2, limit: 2 }), {
    path: posix.join(root, file_path), version: info.version, text: 'second needle\nthird\r',
    startLine: 2, endLine: 3, totalLines: 4, truncated: true,
  });
  assert.equal((await run('read', { file_path })).text, 'needle α\r\nsecond needle\nthird\rno-final');
  const offset = Number.MAX_SAFE_INTEGER;
  assert.deepEqual(await run('read', { file_path, offset }), {
    path: info.path, version: info.version, text: '',
    startLine: offset, endLine: offset - 1, totalLines: 4, truncated: false,
  });
  const empty = await run('write', { file_path: 'empty', content: '' });
  assert.deepEqual(await run('read', { file_path: 'empty' }), {
    ...empty, text: '', startLine: 1, endLine: 0, totalLines: 0, truncated: false,
  });
  await assert.rejects(run('read', { file_path, offset: 0 }), { code: 'FS_INVALID_ARGUMENT' });
  await run('write', { file_path: 'long', content: '界'.repeat(60_000) + '\nnext' });
  const bounded = await run('read', { file_path: 'long' });
  assert.equal(bounded.lineTruncated, true);
  assert.equal(bounded.endLine, 1);
  assert.ok(Buffer.byteLength(bounded.text) <= 128 * 1024);
  assert.equal(bounded.text.includes('\ufffd'), false);
  assert.equal((await run('read', { file_path: 'long', offset: 2 })).text, 'next');
  await assert.rejects(run('write', { file_path: 'overflow', content: 'X'.repeat(2 * 1024 * 1024 + 1) }), { code: 'FS_TOO_LARGE' });
});

test('preview uses LF line numbers, consumes the UTF-8 BOM, and preserves file version and size', { skip }, async (t) => {
  const { root, run, call } = fixture(t);
  const file_path = 'Makefile';
  const content = '\uFEFFfirst\r\n\nsecond\rpart\nlast';
  await run('write', { file_path, content });
  const { path, version, size } = await run('stat', { file_path });
  assert.deepEqual(await run('preview', { file_path, limit: 2 }), {
    path, version, size, text: 'first\r\n\n', startLine: 1, endLine: 2, totalLines: 4, truncated: true,
  });
  assert.deepEqual(await run('preview', { file_path: posix.join(root, file_path), offset: 3 }), {
    path, version, size, text: 'second\rpart\nlast', startLine: 3, endLine: 4, totalLines: 4, truncated: false,
  });
  assert.equal((await run('preview', { file_path, offset: 5 })).text, '');
  assert.equal((await run('read', { file_path })).text, content);
  await run('write', { file_path, content: 'line\n'.repeat(5010) });
  const full = await run('preview', { file_path });
  assert.equal(full.endLine, 5000);
  assert.equal(full.truncated, true);
  await assert.rejects(run('preview', { file_path, limit: 5001 }), { code: 'FS_INVALID_ARGUMENT' });
  await run('write', { file_path, content: '\uFEFF' });
  assert.equal((await run('preview', { file_path })).totalLines, 0);
  await assert.rejects(call('preview', { file_path }), { code: 'FS_WORKSPACE_REQUIRED' });
  await assert.rejects(run('preview', { file_path: '../work-sibling/secret.txt' }), { code: 'FS_OUTSIDE_WORKSPACE' });
  await assert.rejects(run('preview', { file_path: 'link.txt' }), { code: 'FS_SYMLINK' });
  await assert.rejects(run('preview', { file_path: 'binary.txt' }), { code: 'FS_NOT_UTF8' });
});

test('guarded writes are atomic for cooperating requests and edits preserve mixed endings', { skip }, async (t) => {
  const { root, run } = fixture(t);
  const file_path = 'safe case.txt';
  const first = await run('write', { file_path, content: 'one\r\nagain\nagain\r\ntail', expectedVersion: null });
  assert.equal(first.version, (await run('stat', { file_path })).version);
  await assert.rejects(run('write', { file_path, content: 'bad', expectedVersion: null }), { code: 'FS_STALE_VERSION' });
  await assert.rejects(run('edit', { file_path, old_string: 'again', new_string: 'x' }), { code: 'FS_EDIT_MULTIPLE_MATCHES' });
  const result = await run('edit', { file_path, old_string: 'again', new_string: 'new\ntext', replace_all: true, expectedVersion: first.version });
  assert.equal(result.replacements, 2);
  assert.equal((await run('read', { file_path })).text, 'one\r\nnew\r\ntext\nnew\r\ntext\r\ntail');
  await assert.rejects(run('edit', { file_path, old_string: 'no match', new_string: 'x', expectedVersion: first.version }), { code: 'FS_STALE_VERSION' });
  await assert.rejects(run('write', { file_path, content: '\uD800' }), { code: 'FS_INVALID_ARGUMENT' });
  fixtureCommand('import os,sys; os.chmod(sys.argv[1],0o751)', `${root}/${file_path}`);
  const { version } = await run('stat', { file_path });
  const race = await Promise.allSettled(['one', 'two'].map((content) => run('write', { file_path, content, expectedVersion: version })));
  assert.equal(race.filter(({ status }) => status === 'fulfilled').length, 1);
  assert.equal(race.find(({ status }) => status === 'rejected').reason.code, 'FS_STALE_VERSION');
  const mode = fixtureCommand('import os,sys; print(oct(os.stat(sys.argv[1]).st_mode & 0o777))', `${root}/${file_path}`);
  assert.equal(mode, '0o751');
  assert.ok(['one', 'two'].includes((await run('read', { file_path })).text));
});

test('patch validates the full plan, keeps EOLs, and supports add, update, delete and move', { skip }, async (t) => {
  const { root, run } = fixture(t);
  const source = 'safe/deep/ユニコード.txt';
  const update = ['*** Update File: ' + source, '@@ needle α', ' second needle', '-third', '+updated', ' no-final', '*** End of File'];
  await assert.rejects(run('apply_patch', { patch: patch('*** Add File: stop.txt', '+content',
    `*** Update File: ${source}`, '@@', '-not there', '+replacement') }), { code: 'FS_PATCH_MISMATCH' });
  await assert.rejects(run('stat', { file_path: 'stop.txt' }), { code: 'FS_ENOENT' });
  await assert.rejects(run('apply_patch', { patch: patch('*** Delete File: safe/a.txt', '*** Add File: escape/new', '+no') }), { code: 'FS_SYMLINK' });
  assert.equal((await run('stat', { file_path: 'safe/a.txt' })).kind, 'file');
  const { changes } = await run('apply_patch', { patch: patch('*** Add File: added.txt', '+hi', ...update,
    '*** Delete File: safe/a.txt', '*** Update File: safe/literal [x].txt', '*** Move to: moved.txt') });
  assert.deepEqual(changes.map(({ action, path }) => [action, path]), [
    ['add', `${root}/added.txt`], ['update', `${root}/${source}`], ['delete', `${root}/safe/a.txt`], ['move', `${root}/moved.txt`],
  ]);
  assert.equal(changes[3].from, `${root}/safe/literal [x].txt`);
  assert.equal((await run('read', { file_path: 'added.txt' })).text, 'hi\n');
  assert.equal((await run('read', { file_path: 'moved.txt' })).text, 'needle other\n');
  assert.equal((await run('read', { file_path: source })).text, 'needle α\r\nsecond needle\nupdated\nno-final');
  await assert.rejects(run('stat', { file_path: 'safe/a.txt' }), { code: 'FS_ENOENT' });
});

test('patch reports which files were published before a later I/O error', { skip }, async (t) => {
  const transport = localTransport((source) => source.replace('if __name__ == "__main__":', `
import errno
real_replace = os.replace
def fail_one_file(src, dst, **options):
    if dst == 'a.txt':
        raise PermissionError(errno.EACCES, 'fixture publication failure')
    return real_replace(src, dst, **options)
os.replace = fail_one_file
if __name__ == "__main__":`));
  const { root, run } = fixture(t, transport);
  await assert.rejects(run('apply_patch', { patch: patch('*** Add File: added', '+committed',
    '*** Update File: safe/a.txt', '@@', '-needle a', '+must not commit') }), (error) => {
    assert.equal(error.code, 'FS_EACCES');
    assert.equal(error.details.failedPath, `${root}/safe/a.txt`);
    assert.deepEqual(error.details.applied.map(({ path, action }) => [path, action]), [[`${root}/added`, 'add']]);
    return true;
  });
  assert.equal((await run('read', { file_path: 'added' })).text, 'committed\n');
  assert.equal((await run('read', { file_path: 'safe/a.txt' })).text, 'needle a\n');
});

test('glob/grep filter regular files and report bounded omissions', { skip }, async (t) => {
  const { root, run } = fixture(t);
  const deep = `${root}/safe/deep/ユニコード.txt`;
  assert.deepEqual(await run('glob', { pattern: 'safe/**/*.txt' }), {
    paths: [`${root}/safe/a.txt`, deep, `${root}/safe/literal [x].txt`], truncated: false, engine: 'python',
  });
  await assert.rejects(run('glob', { pattern: '../*.txt' }), { code: 'FS_INVALID_ARGUMENT' });
  const result = await run('grep', { pattern: 'needle', include: '**/*.txt' });
  assert.ok(['rg', 'python'].includes(result.engine));
  assert.deepEqual(result.matches.map(({ path, line, text }) => [path, line, text]), [
    [`${root}/safe/a.txt`, 1, 'needle a'], [deep, 1, 'needle α'], [deep, 2, 'second needle'],
    [`${root}/safe/literal [x].txt`, 1, 'needle other'],
  ]);
  assert.equal(result.truncated, false);
  await assert.rejects(run('grep', { pattern: '(' }), { code: 'FS_INVALID_PATTERN' });
  await run('write', { file_path: 'many.txt', content: 'test needle\n'.repeat(205) });
  const many = await run('grep', { pattern: 'needle', path: 'many.txt' });
  assert.equal(many.matches.length, 200);
  assert.equal(many.truncated, true);
});

function pretend(source, operation = 'write') {
  let launches = 0;
  const files = new RemoteFiles({
    async open(_environment, _helper, { signal }) {
      launches++;
      const child = spawn(process.execPath, ['-e', source], { signal, stdio: 'pipe' });
      // Like Transport, own child errors that can precede the asynchronous open's completion.
      child.on('error', () => {});
      return child;
    },
  });
  const args = { file_path: 'fixture.txt', ...(operation === 'write' && { content: 'x' }) };
  return { run: (opts) => files.run(environment, operation, args, { root: '/fixture/project', ...opts }),
    launches: () => launches };
}

test('post-connect auth, failed connection and missing Python are not filesystem errors', async () => {
  const auth = pretend(`process.stderr.write('user@host: Permission denied (publickey).'); process.exitCode = 255;`);
  await assert.rejects(auth.run(), { code: 'REMOTE_AUTH_FAILED' });
  assert.equal(auth.launches(), 1);
  const disconnected = pretend(`process.stderr.write('Connection reset by peer'); process.exitCode = 255;`);
  await assert.rejects(disconnected.run(), { code: 'REMOTE_CONNECTION_FAILED' });
  assert.equal(disconnected.launches(), 1);
  const missing = pretend(`process.stderr.write('sh: python3: not found'); process.exitCode = 127;`);
  await assert.rejects(missing.run(), { code: 'REMOTE_PYTHON_UNAVAILABLE' });
});

test('the client rejects malformed and oversized wire responses', async () => {
  await assert.rejects(pretend(`process.stdout.write('not json');`).run(), { code: 'REMOTE_PROTOCOL_ERROR' });
  await assert.rejects(pretend(`process.stdout.write(Buffer.alloc(2 * 1024 * 1024 + 1));`).run(), { code: 'REMOTE_OUTPUT_LIMIT' });
});

test('the client validates successful results against the requested operation', async (t) => {
  const path = '/fixture/project/fixture.txt';
  const version = `v1:${'a'.repeat(64)}`;
  const text = 'private reply text\n';
  const page = { path, version, text, startLine: 1, endLine: 1, totalLines: 1, truncated: false };
  const cases = [
    ['read', 'incomplete read', { path, version: 'malformed' }],
    ['read', 'missing text with a valid version', { ...page, text: undefined }],
    ['read', 'invalid version token', { ...page, version: `${version}\n` }],
    ['read', 'inconsistent range', { ...page, endLine: 2 }],
    ['read', 'unexpected field is not forwarded', { ...page, diagnostic: { raw: text } }],
    ['write', 'read result is not a write result', page],
    ['stat', 'invalid kind', { path, version, size: 0, kind: 'symlink' }],
    ['edit', 'invalid replacement count', { path, version, replacements: 0 }],
    ['browse', 'invalid directory entry', { path: '/fixture/project', directories: [{ path }], truncated: false }],
    ['apply_patch', 'move without a source', { changes: [{ path, action: 'move', version }] }],
    ['glob', 'collection beyond the helper limit', { paths: Array(201).fill(path), truncated: false, engine: 'python' }],
    ['grep', 'invalid match line', { matches: [{ path, line: 0, text }], truncated: false, engine: 'rg' }],
  ];
  for (const [operation, label, result] of cases) {
    await t.test(`${operation}: ${label}`, async () => {
      const output = JSON.stringify({ ok: true, result });
      const response = pretend(`process.stdout.write(${JSON.stringify(output)});`, operation);
      await assert.rejects(response.run(), { code: 'REMOTE_PROTOCOL_ERROR',
        message: 'The remote helper returned an unexpected response.' });
    });
  }
});

test('the client preserves structured patch failures but rejects malformed failure details', async () => {
  const path = '/fixture/project/fixture.txt';
  const error = { code: 'FS_EACCES', message: 'Permission denied', path, errno: 'EACCES',
    details: { applied: [{ path: '/fixture/project/deleted.txt', action: 'delete' }], failedPath: path } };
  const run = error => {
    const output = JSON.stringify({ ok: false, error });
    return pretend(`process.stdout.write(${JSON.stringify(output)});`, 'apply_patch').run();
  };
  await assert.rejects(run(error), error);
  await assert.rejects(run({ ...error, details: { ...error.details, applied: [{ path, action: 'add' }] } }), {
    code: 'REMOTE_PROTOCOL_ERROR', message: 'The remote helper returned an unexpected response.',
  });
});

test('cancellation and timeout are distinct and never replay a mutation', async () => {
  const pending = pretend(`setInterval(() => {}, 1000);`);
  const controller = new AbortController();
  const running = pending.run({ signal: controller.signal });
  controller.abort();
  await assert.rejects(running, { code: 'ABORT_ERR' });
  await assert.rejects(pending.run({ signal: controller.signal }), { code: 'ABORT_ERR' });
  assert.equal(pending.launches(), 1);
  await assert.rejects(pending.run({ signal: AbortSignal.timeout(50) }), { code: 'REMOTE_TIMEOUT' });
  assert.equal(pending.launches(), 2);
});

test('skillscan lists bundles and flat files, skips hidden and symlinked entries', { skip }, async (t) => {
  const { root, run } = fixture(t);
  fixtureCommand(String.raw`
import sys
from pathlib import Path
root = Path(sys.argv[1])
skills = root / 'project-skills'
(skills / 'one' / 'nested').mkdir(parents=True)
(skills / 'one' / 'SKILL.md').write_text('---\nname: one\ndescription: First skill.\n---\nbody\n', encoding='utf-8')
(skills / 'two.md').write_text('---\nname: two\ndescription: Second skill.\n---\nbody\n', encoding='utf-8')
(skills / 'notes.txt').write_text('ignored\n', encoding='utf-8')
(skills / '.hidden').mkdir()
(skills / '.hidden' / 'SKILL.md').write_text('---\nname: hidden\ndescription: Hidden.\n---\n', encoding='utf-8')
(root / 'outside-skill').mkdir()
(root / 'outside-skill' / 'SKILL.md').write_text('---\nname: outside\ndescription: Outside.\n---\n', encoding='utf-8')
(skills / 'linked').symlink_to(root / 'outside-skill', target_is_directory=True)
`, root);
  const reply = await run('skillscan', {
    roots: [
      { path: `${root}/project-skills`, source: 'remote-claude', rank: 300 },
      { path: `${root}/missing-skills`, source: 'remote-dsh', rank: 100 },
    ],
  });
  assert.equal(reply.complete, true);
  assert.deepEqual(reply.skills.map(skill => [skill.path, skill.source, skill.rank]), [
    [`${root}/project-skills/one/SKILL.md`, 'remote-claude', 300],
    [`${root}/project-skills/two.md`, 'remote-claude', 300],
  ]);
  assert.match(reply.skills[0].head, /^---\nname: one\n/);
  await assert.rejects(run('skillscan', { roots: [] }), { code: 'FS_INVALID_ARGUMENT' });
  await assert.rejects(run('skillscan', { roots: [{ path: `${root}/project-skills`, source: 'x', rank: 1e9 }] }),
    { code: 'FS_INVALID_ARGUMENT' });
});
