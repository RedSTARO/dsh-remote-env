import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { chmod, mkdtemp, readFile, readdir, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { inflateSync } from 'node:zlib';
import { Transport, validateEnvironment } from '../plugin/lib/transport.js';

const WINDOWS = process.platform === 'win32';

function hostKey(type, ...values) {
  const blob = Buffer.concat([type, ...values].flatMap((value) => {
    const data = Buffer.from(value);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    return [length, data];
  }));
  return { type, key: blob.toString('base64'), fingerprint: `SHA256:${createHash('sha256').update(blob).digest('base64url')
    .replaceAll('-', '+').replaceAll('_', '/')}` };
}

const ED25519 = Object.freeze(hostKey('ssh-ed25519', Buffer.alloc(32, 42)));
const RSA = Object.freeze(hostKey('ssh-rsa', [1, 0, 1], Buffer.alloc(256, 0x7f)));
const ECDSA = Object.freeze(hostKey('ecdsa-sha2-nistp256', 'nistp256', [4, ...Array(64).fill(3)]));
const SSH = Object.freeze({ kind: 'ssh', host: 'dev.example.invalid', user: 'developer', port: 2222, trust: ED25519 });
const SOURCE = '# \' " \\ $ ` ; | #\nprint("你好 🌍")\n';

class FakeChild extends EventEmitter {
  constructor(capture) {
    super();
    this.stdin = capture ? null : new PassThrough();
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.killCalls = [];
    this.closed = false;
  }

  finish(code = 0, signal = null) {
    if (this.closed) return;
    this.closed = true;
    this.stdin?.destroy();
    this.stdout.end();
    this.stderr.end();
    this.emit('close', code, signal);
  }

  kill(signal) {
    this.killCalls.push(signal);
    setImmediate(() => this.finish(null, signal));
    return true;
  }
}

function stubSpawn(onSpawn = () => {}) {
  const calls = [];
  return {
    calls,
    spawn(program, args, options) {
      const child = new FakeChild(options.stdio[0] === 'ignore');
      const call = { program, args, options, child };
      calls.push(call);
      onSpawn(call);
      return child;
    },
  };
}

function captureOutput(stdout = '', stderr = '', code = 0) {
  return ({ child }) => process.nextTick(() => {
    child.emit('spawn');
    child.stdout.write(stdout);
    child.stderr.write(stderr);
    child.finish(code);
  });
}

function start({ child }) {
  process.nextTick(() => child.emit('spawn'));
}

async function temporaryRoot(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh transport unit % '));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  return dir;
}

async function assertClean(dir) {
  for (let n = 0; n < 50; n += 1) {
    if ((await readdir(dir)).length === 0) return;
    await delay(10);
  }
  assert.deepEqual(await readdir(dir), []);
}

function option(args, name) {
  return args.find((arg, index) => args[index - 1] === '-o' && arg.startsWith(`${name}=`))?.slice(name.length + 1);
}

function checkBootstrap(bootstrap) {
  const m = /^import base64,zlib;exec\(compile\(zlib\.decompress\(base64\.b64decode\("([A-Za-z\d+/]+=*)"\)\)\.decode\("utf-8"\),"<dsh-remote-helper>","exec"\)\)$/.exec(bootstrap);
  assert.ok(m, 'only fixed Python launcher and base64 payload are allowed');
  assert.equal(inflateSync(Buffer.from(m[1], 'base64')).toString('utf8'), SOURCE);
}

test('normalizes and copies only explicit transport config', () => {
  assert.deepEqual(validateEnvironment({ ...SSH, host: 'DEV.Example.Invalid.', port: undefined, trust: undefined,
    command: 'ignored', proxyCommand: 'ignored', sshConfig: 'ignored' }), {
    kind: 'ssh', host: 'dev.example.invalid.', user: 'developer', port: 22,
  });
  assert.equal(validateEnvironment({ ...SSH, host: '[2001:DB8::1]' }).host, '2001:db8::1');
  assert.equal(validateEnvironment({ ...SSH, host: '127.0.0.1' }).host, '127.0.0.1');
  assert.notEqual(validateEnvironment(SSH).trust, ED25519);
  assert.deepEqual(validateEnvironment({ kind: 'wsl', distribution: 'Debian 测试', additionalArgs: ['ignored'] }), {
    kind: 'wsl', distribution: 'Debian 测试',
  });
});

test('rejects endpoint/argument injection and unsafe identity expansion', () => {
  for (const host of ['-F', 'a,b', 'a b', 'a\nb', 'u@h', 'ssh://h', '[::1]:22', 'h:22', '::1%0', '*.x', '1.2.3', '0x7f000001']) {
    assert.throws(() => validateEnvironment({ ...SSH, host }), { code: 'REMOTE_INVALID_ENVIRONMENT' });
  }
  for (const port of ['22', 0, 65536, 2.5, null]) {
    assert.throws(() => validateEnvironment({ ...SSH, port }), { code: 'REMOTE_INVALID_ENVIRONMENT' });
  }
  for (const user of ['-u', '', 'a@b', 'a b', 'a\n']) {
    assert.throws(() => validateEnvironment({ ...SSH, user }), { code: 'REMOTE_INVALID_ENVIRONMENT' });
  }
  for (const distribution of ['--user', 'b\n', ' a', 'a/b', 'a\\b', 'a"b', 'a\0b']) {
    assert.throws(() => validateEnvironment({ kind: 'wsl', distribution }), { code: 'REMOTE_INVALID_ENVIRONMENT' });
  }
  for (const identityFile of ['~/.ssh/id_ed25519', 'relative', path.resolve('a%h'), path.resolve('a${HOME}'), '']) {
    assert.throws(() => validateEnvironment({ ...SSH, identityFile }), { code: 'REMOTE_INVALID_ENVIRONMENT' });
  }
});

test('scan is endpoint-scoped, filters malformed/unrelated output and never writes trust', async (t) => {
  const dir = await temporaryRoot(t);
  const endpoint = '[2001:db8::1]:2222';
  const record = (candidate, from = endpoint) => `${from} ${candidate.type} ${candidate.key}`;
  const badBlob = hostKey('ssh-ed25519', [42]);
  const stub = stubSpawn(captureOutput([
    '# remote banner', record(ED25519), record(ED25519), record(RSA), record(ECDSA), record(ED25519, '[another.host]:2222'),
    record(ED25519, '[2001:db8::1]:22'), record(badBlob), record({ ...ED25519, type: 'ssh-rsa' }),
    record({ ...ED25519, key: `${ED25519.key}===` }), '',
  ].join('\r\n'), 'SSH banner'));
  const transport = new Transport({ knownHostsDir: dir, spawn: stub.spawn });
  const result = await transport.scan({ kind: 'ssh', host: '[2001:DB8::1]', port: 2222, trust: { stale: true } });
  assert.deepEqual(result, [ED25519, RSA, ECDSA]);
  assert.equal(stub.calls.length, 1);
  const [{ args, program, options }] = stub.calls;
  assert.match(program, /(?:^|[/\\])ssh-keyscan(?:\.exe)?$/i);
  assert.deepEqual(args, ['-T', '5', '-p', '2222', '-t', 'ed25519,ecdsa,rsa', '--', '2001:db8::1']);
  assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe']);
  assert.equal(options.shell, false);
  assert.deepEqual(await readdir(dir), []);
  await assert.rejects(transport.scan({ kind: 'ssh', host: 'a,b' }), { code: 'REMOTE_INVALID_ENVIRONMENT' });
  assert.equal(stub.calls.length, 1);
});

test('scan surfaces spawn, nonzero exit and bounded-output failures', async () => {
  const config = { kind: 'ssh', host: 'example.invalid' };
  const missing = Object.assign(new Error('ssh-keyscan missing'), { code: 'ENOENT' });
  const noBinary = stubSpawn(({ child }) => process.nextTick(() => {
    child.emit('error', missing);
    child.finish(-2);
  }));
  await assert.rejects(new Transport({ spawn: noBinary.spawn }).scan(config), { code: 'ENOENT' });
  const failed = stubSpawn(captureOutput('', 'Could not resolve hostname', 1));
  await assert.rejects(new Transport({ spawn: failed.spawn }).scan(config), {
    code: 'REMOTE_SSH_SCAN_FAILED', message: /Could not resolve hostname/,
  });
  const excessive = stubSpawn(({ child }) => process.nextTick(() => {
    child.emit('spawn');
    child.stdout.write(Buffer.alloc(40 * 1024));
    child.stderr.write(Buffer.alloc(40 * 1024));
  }));
  await assert.rejects(new Transport({ spawn: excessive.spawn }).scan(config), { code: 'REMOTE_TRANSPORT_OUTPUT_LIMIT' });
  assert.deepEqual(excessive.calls[0].child.killCalls, ['SIGKILL']);
});

test('scan aborts even when another listener stops propagation', async () => {
  const controller = new AbortController();
  controller.signal.addEventListener('abort', (event) => event.stopImmediatePropagation());
  const stub = stubSpawn(start);
  const pending = new Transport({ spawn: stub.spawn }).scan(SSH, controller.signal);
  controller.abort('stop');
  await assert.rejects(pending, { name: 'AbortError', code: 'ABORT_ERR', cause: 'stop' });
  assert.deepEqual(stub.calls[0].child.killCalls, ['SIGKILL']);
});

test('rejects unverified or inconsistent pins and invalid source before spawn', async (t) => {
  const dir = await temporaryRoot(t);
  const stub = stubSpawn();
  const transport = new Transport({ knownHostsDir: dir, spawn: stub.spawn });
  await assert.rejects(transport.open({ ...SSH, trust: undefined }, SOURCE), { code: 'REMOTE_HOST_KEY_REQUIRED' });
  for (const pin of [null, { ...ED25519, fingerprint: RSA.fingerprint }, { ...ED25519, type: 'ssh-rsa' },
    hostKey('ssh-ed25519', [42]), { ...ED25519, key: ED25519.key + '\n' }, { ...ED25519, fingerprint: ED25519.fingerprint + '=' }]) {
    await assert.rejects(transport.open({ ...SSH, trust: pin }, SOURCE), { code: 'REMOTE_HOST_KEY_INVALID' });
  }
  await assert.rejects(transport.open(SSH, 'x'.repeat(256 * 1024 + 1)), { code: 'REMOTE_INVALID_SOURCE' });
  assert.equal(stub.calls.length, 0);
  assert.deepEqual(await readdir(dir), []);
});

test('strict SSH argv and isolated pins are ready before spawn and removed after close', async (t) => {
  const dir = await temporaryRoot(t);
  const stub = stubSpawn((call) => {
    call.pin = readFile(path.join(call.options.cwd, 'known_hosts'), 'utf8');
    start(call);
  });
  const transport = new Transport({ knownHostsDir: dir, spawn: stub.spawn });
  const safeIdentity = path.resolve('explicit private key');
  const [first, second] = await Promise.all([
    transport.open({ ...SSH, configFile: 'ignored', command: 'ignored' }, SOURCE),
    transport.open({ ...SSH, trust: RSA, identityFile: safeIdentity }, SOURCE),
  ]);
  const edCall = stub.calls.find((call) => call.child === first);
  const rsaCall = stub.calls.find((call) => call.child === second);
  for (const call of [edCall, rsaCall]) {
    const { program, args, options } = call;
    assert.match(program, /(?:^|[/\\])ssh(?:\.exe)?$/i);
    assert.deepEqual(args.slice(0, 3), ['-F', 'none', '-T']);
    assert.deepEqual(args.slice(-7, -1), ['-p', '2222', '-l', 'developer', '--', SSH.host]);
    for (const [name, expected] of Object.entries({
      BatchMode: 'yes', PreferredAuthentications: 'publickey', PasswordAuthentication: 'no',
      KbdInteractiveAuthentication: 'no', NumberOfPasswordPrompts: '0', IdentityFile: 'none',
      StrictHostKeyChecking: 'yes', NoHostAuthenticationForLocalhost: 'no', VerifyHostKeyDNS: 'no',
      UserKnownHostsFile: 'known_hosts', GlobalKnownHostsFile: 'none', KnownHostsCommand: 'none', UpdateHostKeys: 'no',
      ForwardAgent: 'no', ForwardX11: 'no', ClearAllForwardings: 'yes', PermitLocalCommand: 'no', Tunnel: 'no',
      AddKeysToAgent: 'no', ControlMaster: 'no', ControlPath: 'none', ProxyCommand: 'none', ProxyJump: 'none',
    })) assert.equal(option(args, name), expected, name);
    assert.deepEqual(options.stdio, ['pipe', 'pipe', 'pipe']);
    assert.equal(options.shell, false);
    assert.equal(path.dirname(options.cwd), await realpath(dir));
    const configuredKey = call === edCall ? ED25519 : RSA;
    assert.equal(await call.pin, `${option(args, 'HostKeyAlias')} ${configuredKey.type} ${configuredKey.key}\n`);
    if (!WINDOWS) {
      assert.equal((await stat(options.cwd)).mode & 0o777, 0o700);
      assert.equal((await stat(path.join(options.cwd, 'known_hosts'))).mode & 0o777, 0o600);
    }
    const launcher = /^exec python3 -I -u -c '([^']*)'$/.exec(args.at(-1));
    assert.ok(launcher, 'SSH must receive one POSIX command string with a single quoted argument');
    checkBootstrap(launcher[1]);
  }
  assert.notEqual(edCall.options.cwd, rsaCall.options.cwd);
  assert.equal(option(edCall.args, 'HostKeyAlgorithms'), ED25519.type);
  assert.equal(option(rsaCall.args, 'HostKeyAlgorithms'), 'rsa-sha2-512,rsa-sha2-256');
  assert.equal(option(edCall.args, 'IdentitiesOnly'), 'no');
  assert.ok(!edCall.args.includes('-i'));
  assert.equal(option(rsaCall.args, 'IdentitiesOnly'), 'yes');
  assert.equal(rsaCall.args[rsaCall.args.indexOf('-i') + 1], safeIdentity);
  const closed = once(first, 'close');
  first.finish(255);
  assert.deepEqual(await closed, [255, null]);
  second.finish();
  await assertClean(dir);
});

test('SSH refuses a writable, non-sticky pin root on POSIX', { skip: WINDOWS }, async (t) => {
  const dir = await temporaryRoot(t);
  await chmod(dir, 0o777);
  const spawn = () => assert.fail('spawned with an unsafe pin directory');
  await assert.rejects(new Transport({ knownHostsDir: dir, spawn }).open(SSH, SOURCE), {
    code: 'REMOTE_UNSAFE_KNOWN_HOSTS_DIR',
  });
  assert.deepEqual(await readdir(dir), []);
});

test('open catches earliest spawn failure and cleans the fixture', async (t) => {
  const dir = await temporaryRoot(t);
  const missing = Object.assign(new Error('ssh missing'), { code: 'ENOENT' });
  const stub = stubSpawn(({ child }) => process.nextTick(() => {
    child.emit('error', missing);
    child.finish(-2);
  }));
  await assert.rejects(new Transport({ knownHostsDir: dir, spawn: stub.spawn }).open(SSH, SOURCE), { code: 'ENOENT' });
  assert.deepEqual(await readdir(dir), []);
  const syncFailure = new Transport({ knownHostsDir: dir, spawn: () => { throw missing; } });
  await assert.rejects(syncFailure.open(SSH, SOURCE), { code: 'ENOENT' });
  assert.deepEqual(await readdir(dir), []);
});

test('aborts before and during local spawn, or terminates a returned child locally', async (t) => {
  const dir = await temporaryRoot(t);
  const stub = stubSpawn(start);
  const transport = new Transport({ knownHostsDir: dir, spawn: stub.spawn });
  const before = AbortSignal.abort('stop');
  await assert.rejects(transport.open(SSH, SOURCE, { signal: before }), { name: 'AbortError', code: 'ABORT_ERR' });
  await assert.rejects(transport.scan(SSH, before), { name: 'AbortError', code: 'ABORT_ERR' });
  assert.equal(stub.calls.length, 0);

  const during = new AbortController();
  const startup = stubSpawn(({ child }) => process.nextTick(() => {
    during.abort('cancel startup');
    child.emit('spawn');
  }));
  await assert.rejects(new Transport({ knownHostsDir: dir, spawn: startup.spawn }).open(SSH, SOURCE, { signal: during.signal }),
    { name: 'AbortError', code: 'ABORT_ERR', cause: 'cancel startup' });
  assert.deepEqual(startup.calls[0].child.killCalls, ['SIGKILL']);
  assert.deepEqual(await readdir(dir), []);

  const after = new AbortController();
  const child = await transport.open(SSH, SOURCE, { signal: after.signal });
  const runtimeError = new Error('later error');
  const seen = once(child, 'error');
  child.emit('error', runtimeError);
  assert.deepEqual(await seen, [runtimeError]);
  const closed = once(child, 'close');
  after.abort();
  assert.deepEqual(await closed, [null, 'SIGKILL']);
  for (const stream of [child.stdin, child.stdout, child.stderr]) assert.equal(stream.destroyed, true);
  await assertClean(dir);
});

test('WSL discovery and open use direct exec, Windows-only, with sanitized environment', async () => {
  const wsl = { kind: 'wsl', distribution: 'Debian 测试' };
  if (!WINDOWS) {
    const transport = new Transport({ spawn: () => assert.fail('WSL spawn outside Windows') });
    assert.deepEqual(await transport.listWsl(), []);
    await assert.rejects(transport.open(wsl, SOURCE), { code: 'REMOTE_WSL_UNSUPPORTED' });
    return;
  }
  const old = process.env.WSLENV;
  process.env.WSLENV = 'SSH_AUTH_SOCK:API_KEY';
  try {
    const stub = stubSpawn((call) => {
      if (call.args[0] === '--list') captureOutput(Buffer.from('\ufeffDebian\r\nDebian 测试\r\n--bad\r\nDebian\r\n', 'utf16le'))(call);
      else start(call);
    });
    const transport = new Transport({ spawn: stub.spawn });
    assert.deepEqual(await transport.listWsl(), ['Debian', 'Debian 测试']);
    assert.deepEqual(stub.calls[0].args, ['--list', '--quiet']);
    const child = await transport.open(wsl, SOURCE);
    const { args, program, options } = stub.calls[1];
    assert.equal(child, stub.calls[1].child);
    assert.match(program, /(?:^|[/\\])wsl\.exe$/i);
    assert.deepEqual(args.slice(0, -1), ['--distribution', 'Debian 测试', '--cd', '~', '--exec', 'python3', '-I', '-u', '-c']);
    checkBootstrap(args.at(-1));
    for (const call of stub.calls) {
      const { PATH, WSLENV, ...rest } = call.options.env;
      assert.equal(PATH, '');
      assert.equal(WSLENV, '');
      const keys = Object.keys(rest).map((key) => key.toUpperCase());
      assert.ok(!keys.includes('SSH_AUTH_SOCK') && !keys.includes('API_KEY'));
    }
    assert.deepEqual(options.stdio, ['pipe', 'pipe', 'pipe']);
    child.finish(1);
  } finally {
    if (old === undefined) delete process.env.WSLENV;
    else process.env.WSLENV = old;
  }
});
