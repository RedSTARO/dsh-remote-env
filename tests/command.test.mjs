import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { runCommand } from '../plugin/lib/command.js';
import { Transport } from '../plugin/lib/transport.js';

const windows = process.platform === 'win32';
const distribution = process.env.DSH_TEST_WSL_DISTRO || 'Debian';
const environment = { kind: 'wsl', distribution };
const executable = windows ? 'wsl.exe' : 'python3';
const argsFor = (source, ...args) => [
  ...(windows ? ['--distribution', distribution, '--cd', '/tmp', '--exec', 'python3'] : []),
  '-I', '-u', '-c', source, ...args,
];
function python(source, ...args) {
  return execFileSync(executable, argsFor(source, ...args), { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 8_000 }).trim();
}
let available = false;
try { available = (windows || process.platform === 'linux') && python('import os; print(os.access("/bin/bash", os.X_OK))') === 'True'; }
catch { /* Environment-dependent integration test. */ }
const options = { skip: !available && 'Requires Linux Python 3 and Bash (via WSL on Windows)', timeout: 16_000 };

function fixture(t) {
  const root = python('import tempfile; print(tempfile.mkdtemp(prefix="dsh-cmd-"))');
  assert.match(root, /^\/.*dsh-cmd-[\w-]+$/u);
  t.after(() => python('import shutil,sys; shutil.rmtree(sys.argv[1])', root));
  const transport = windows ? new Transport() : {
    async open(_environment, source) {
      const child = spawn(executable, argsFor(source), { stdio: 'pipe', env: { ...process.env, DSH_COMMAND_TEST_ONLY: 'not forwarded' } });
      await once(child, 'spawn');
      return child;
    },
  };
  return { root, run: (command, options) => runCommand(transport, environment, { command, root, cwd: root, signal: t.signal, ...options }) };
}

test('runs in the remote cwd, returning separate UTF-8 streams and the actual exit code', options, async t => {
  const { root, run } = fixture(t);
  python('import os,sys; os.mkdir(sys.argv[1])', `${root}/nested`);
  const progress = { stdout: '', stderr: '' };
  const result = await run('printf "%s\n" "$PWD"; printf "水 🌍"; printf "错误" >&2; test -z "$DSH_COMMAND_TEST_ONLY" || exit 99; exit 23', {
    cwd: `${root}/nested`, onOutput: (stream, data) => { progress[stream] += data; },
  });
  assert.deepEqual(result, { stdout: `${root}/nested\n水 🌍`, stderr: '错误', exitCode: 23, signal: null, timedOut: false, truncated: false });
  assert.deepEqual(progress, { stdout: result.stdout, stderr: result.stderr });
});

test('marks timeouts and tails; rejects an outside or symlink cwd before executing', options, async t => {
  const { root, run } = fixture(t);
  python('import os,sys; os.symlink("/tmp", sys.argv[1])', `${root}/link`);
  for (const cwd of [`${root}/link`, '/tmp']) {
    await assert.rejects(run('printf should-not-run', { cwd }), { code: 'REMOTE_COMMAND_FAILED' });
  }
  const timed = await run('printf start; sleep 30', { timeoutMs: 250 });
  assert.equal(timed.timedOut, true);
  assert.equal(timed.stdout, 'start');
  assert.ok(timed.signal || timed.exitCode !== 0);
  const flood = await run(`python3 -c 'print("x" * 40000)'; printf tail`);
  assert.equal(flood.truncated, true);
  assert.equal(flood.stdout.length, 16_384);
  assert.ok(flood.stdout.endsWith('\ntail'));
});

test('cancels a launched command without replay or subsequent writes', options, async t => {
  const { root, run } = fixture(t);
  const cancel = new AbortController();
  await assert.rejects(run('printf start; sleep 1; printf unexpected > should-not-exist', {
    signal: AbortSignal.any([t.signal, cancel.signal]), onOutput: () => cancel.abort(),
  }), { code: 'REMOTE_COMMAND_CANCELLED' });
  assert.equal(python('import os,sys; print(os.path.exists(sys.argv[1]))', `${root}/should-not-exist`), 'False');
});

test('rejects invalid inputs before contacting the transport', async () => {
  let opens = 0;
  const transport = { open() { opens++; throw new Error('should not connect'); } };
  for (const command of ['', '  ', 'bad\0argument', '💡'.repeat(8193)]) {
    await assert.rejects(runCommand(transport, environment, { command }), { code: 'REMOTE_BAD_COMMAND' });
  }
  for (const timeoutMs of [0, 1.5, 600_001]) {
    await assert.rejects(runCommand(transport, environment, { command: 'true', timeoutMs }), { code: 'REMOTE_BAD_TIMEOUT' });
  }
  assert.equal(opens, 0);
});
