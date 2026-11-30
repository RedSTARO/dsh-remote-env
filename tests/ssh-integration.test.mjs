import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { userInfo } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runCommand } from '../plugin/lib/command.js';
import { RemoteFiles } from '../plugin/lib/files.js';
import { Transport } from '../plugin/lib/transport.js';

// Run in Linux (e.g. Debian WSL) as an unprivileged login account:
// DSH_TEST_SSH_INTEGRATION=1 node --test tests/ssh-integration.test.mjs
// Needs preinstalled OpenSSH (including ssh-keyscan), GNU timeout, Python 3 and Bash.
// sshd must already be runnable by this user (Debian needs /run/sshd).
const HOST = '127.0.0.1';
const SSHD = '/usr/sbin/sshd';
const ENV = { PATH: '/usr/bin:/bin', LC_ALL: 'C' };
const enabled = process.platform === 'linux' && process.env.DSH_TEST_SSH_INTEGRATION === '1';

function run(program, args) {
  return execFileSync(program, args, {
    env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 3_000, killSignal: 'SIGKILL',
  }).trim();
}

async function keygen(file) {
  run('/usr/bin/ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'dsh-loopback-test', '-f', file]);
  const [type, key] = (await readFile(`${file}.pub`, 'utf8')).split(/\s+/);
  const fingerprint = run('/usr/bin/ssh-keygen', ['-l', '-E', 'sha256', '-f', `${file}.pub`]).split(/\s+/)[1];
  return { type, key, fingerprint };
}

async function listen(server, port = 0) {
  const ready = once(server, 'listening');
  server.listen({ host: HOST, port });
  await ready;
  return server.address().port;
}

function close(server) {
  return new Promise((resolve, reject) => server.close(error => {
    if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') reject(error);
    else resolve();
  }));
}

function sshFixture(config) {
  const sessions = new Set();
  let diagnostics = '';
  const note = text => { diagnostics = (diagnostics + text).slice(-8192); };
  // Inetd mode: keep the kernel-assigned loopback port bound here rather than
  // releasing it before starting sshd. Only fixture sshd receives these sockets.
  const server = createServer({ pauseOnConnect: true }, socket => {
    try {
      if (sessions.size >= 8) return;
      const child = spawn('/usr/bin/timeout', ['--kill-after=2s', '12s', SSHD, '-i', '-e', '-f', config], {
        env: ENV, detached: true, stdio: [socket, socket, 'pipe'],
      });
      child.on('error', error => note(`${error.message}\n`));
      child.stderr.setEncoding('utf8').on('data', note);
      const session = { child, done: new Promise(resolve => child.once('close', resolve)) };
      sessions.add(session);
      void session.done.then(() => sessions.delete(session));
    } catch (error) {
      note(`${error.message}\n`);
    } finally {
      socket.destroy(); // sshd inherits its own descriptors for the accepted socket.
    }
  });
  return {
    server,
    diagnostics: () => diagnostics.trim(),
    async stop() {
      await close(server);
      const remaining = [...sessions];
      for (const { child } of remaining) {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      }
      await Promise.all(remaining.map(({ done }) => done));
      assert.equal(sessions.size, 0, 'fixture sshd workers exited');
    },
  };
}

async function assertPinsRemoved(directory) {
  for (let attempt = 0; attempt < 50; attempt++) {
    if ((await readdir(directory)).length === 0) return;
    await delay(20);
  }
  assert.deepEqual(await readdir(directory), [], 'Transport must remove its disposable pin files');
}

test('loopback SSH checks host pins, reads and writes files, and runs Bash', {
  skip: !enabled && 'Opt in with DSH_TEST_SSH_INTEGRATION=1 from Linux/WSL',
  timeout: 30_000,
}, async t => {
  const { uid, username, homedir, shell } = userInfo();
  assert.notEqual(uid, 0, 'Run the fixture as an unprivileged account');
  assert.match(username, /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/);
  assert.match(shell ?? '', /^\/(?:usr\/)?bin\/(?:bash|dash|sh)$/, 'Use a standard sh or Bash login shell');
  const home = await realpath(homedir);
  assert.match(home, /^\/[A-Za-z0-9_./-]+$/, 'The private home needs a plain, absolute Linux path');
  const homeInfo = await lstat(home);
  assert.ok(homeInfo.isDirectory() && homeInfo.uid === uid && (homeInfo.mode & 0o022) === 0,
    'StrictModes needs a home owned by the current user and not writable by others');
  // OpenSSH can source the system rc even with PermitUserRC disabled. Do not run it.
  await assert.rejects(lstat('/etc/ssh/sshrc'), { code: 'ENOENT' }, 'A system-wide SSH rc is not compatible with this fixture');
  // Keep the keys below the account home: StrictModes also checks ancestors of authorized_keys.
  const directory = await mkdtemp(path.join(home, '.dsh-ssh-integration-'));
  const authSocket = process.env.SSH_AUTH_SOCK;
  delete process.env.SSH_AUTH_SOCK;
  let fixture;
  let port;
  t.after(async () => {
    try {
      await fixture?.stop();
      if (port !== undefined) {
        const check = createServer(socket => socket.destroy());
        try {
          assert.equal(await listen(check, port), port, 'the fixture released its loopback port');
        } finally {
          await close(check);
        }
      }
    } finally {
      if (authSocket !== undefined) process.env.SSH_AUTH_SOCK = authSocket;
      await rm(directory, { recursive: true, force: true });
      await assert.rejects(lstat(directory), { code: 'ENOENT' });
    }
  });

  const hostKey = path.join(directory, 'host');
  const identityFile = path.join(directory, 'identity');
  const trust = await keygen(hostKey);
  const otherPin = await keygen(identityFile);
  assert.notEqual(otherPin.fingerprint, trust.fingerprint);
  const authorized = path.join(directory, 'authorized_keys');
  await writeFile(authorized, `restrict,from="${HOST}" ${otherPin.type} ${otherPin.key}\n`, { mode: 0o600 });
  const pins = path.join(directory, 'pins');
  const root = path.join(directory, 'workspace');
  await mkdir(pins, { mode: 0o700 });
  await mkdir(root, { mode: 0o700 });
  const config = path.join(directory, 'sshd_config');
  await writeFile(config, `AddressFamily inet
ListenAddress ${HOST}
HostKey ${hostKey}
HostKeyAlgorithms ssh-ed25519
PidFile none
AuthorizedKeysFile ${authorized}
StrictModes yes
AllowUsers ${username}@${HOST}
PermitRootLogin no
AuthenticationMethods publickey
PasswordAuthentication no
KbdInteractiveAuthentication no
DisableForwarding yes
PermitTunnel no
PermitTTY no
PermitUserRC no
PermitUserEnvironment no
UseDNS no
LoginGraceTime 6
SetEnv HOME=${directory} PATH=/usr/bin:/bin BASH_ENV=/dev/null ENV=/dev/null
`, { mode: 0o600 });
  run(SSHD, ['-t', '-f', config]);
  fixture = sshFixture(config);
  port = await listen(fixture.server);
  assert.ok(port >= 1024, 'fixture needs a high, unprivileged ephemeral port');
  const signal = AbortSignal.any([t.signal, AbortSignal.timeout(15_000)]);
  const endpoint = { kind: 'ssh', host: HOST, port, user: username, identityFile };
  const transport = new Transport({ knownHostsDir: pins });
  try {
    // Compare discovery to the independently generated key, not to a first-use pin.
    assert.deepEqual(await transport.scan(endpoint, signal), [trust]);
    assert.deepEqual(await readdir(pins), [], 'scan must not store trust');
    const rejected = await transport.open({ ...endpoint, trust: otherPin }, 'print("unexpected helper execution")', { signal });
    const closed = once(rejected, 'close');
    let stdout = '';
    let stderr = '';
    rejected.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    rejected.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    rejected.stdin.end();
    assert.deepEqual(await closed, [255, null], stderr);
    assert.match(stderr, /Host key verification failed/);
    assert.equal(stdout, '');
    await assertPinsRemoved(pins);

    const environment = { ...endpoint, trust };
    const files = new RemoteFiles(transport);
    const file_path = 'smoke.txt';
    const content = 'SSH says 你好 🌍\nSecond line';
    const settings = { root, cwd: root, signal };
    const written = await files.run(environment, 'write', { file_path, content, expectedVersion: null }, settings);
    const read = await files.run(environment, 'read', { file_path }, settings);
    assert.equal(read.text, content);
    assert.equal(read.version, written.version);
    assert.equal(await readFile(path.join(root, file_path), 'utf8'), content);
    const result = await runCommand(transport, environment, {
      ...settings, timeoutMs: 3_000,
      command: '[[ -n $BASH_VERSION ]] || exit 2; printf "%s\\n%s" "$HOME" "$(<smoke.txt)"; exit 23',
    });
    assert.deepEqual(result, {
      stdout: `${directory}\n${content}`, stderr: '', exitCode: 23, signal: null, timedOut: false, truncated: false,
    });
    await assertPinsRemoved(pins);
  } catch (error) {
    const diagnostics = fixture.diagnostics();
    if (diagnostics) t.diagnostic(diagnostics);
    throw error;
  }
});
