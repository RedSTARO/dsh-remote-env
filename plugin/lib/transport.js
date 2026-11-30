import { spawn as systemSpawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';

const WINDOWS = process.platform === 'win32';
const HOST_ALIAS = 'dsh-remote-env-pinned';
const NOOP = () => {};
const KEY_TYPES = new Set([
  'ssh-ed25519', 'ssh-rsa', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521',
]);
const SSH_OPTIONS = [
  'BatchMode=yes', 'PreferredAuthentications=publickey', 'PubkeyAuthentication=yes',
  'PasswordAuthentication=no', 'KbdInteractiveAuthentication=no', 'HostbasedAuthentication=no',
  'GSSAPIAuthentication=no', 'NumberOfPasswordPrompts=0', 'IdentityFile=none',
  'StrictHostKeyChecking=yes', 'NoHostAuthenticationForLocalhost=no',
  `HostKeyAlias=${HOST_ALIAS}`, 'UserKnownHostsFile=known_hosts', 'GlobalKnownHostsFile=none',
  'KnownHostsCommand=none', 'VerifyHostKeyDNS=no', 'UpdateHostKeys=no', 'CheckHostIP=no',
  'CanonicalizeHostname=no', 'PermitLocalCommand=no', 'ProxyCommand=none', 'ProxyJump=none',
  'ForwardAgent=no', 'ForwardX11=no', 'ClearAllForwardings=yes', 'Tunnel=no',
  'AddKeysToAgent=no', 'ControlMaster=no', 'ControlPath=none', 'EscapeChar=none',
  'ConnectTimeout=10', 'ConnectionAttempts=1', 'ServerAliveInterval=15', 'ServerAliveCountMax=2',
];
const WINDOWS_ENV = new Set([
  'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
  'PROGRAMDATA', 'TEMP', 'TMP',
]);
const SOURCE_LIMIT = 256 * 1024;
// Windows limits the entire command line to 32,767 UTF-16 code units, including ssh options.
const BOOTSTRAP_LIMIT = 28 * 1024;
const CAPTURE_LIMIT = 64 * 1024;
const CAPTURE_TIMEOUT = 15_000;

function failure(code, message, options) {
  return Object.assign(new Error(message, options), { code });
}

function invalidEnvironment(message) {
  return Object.assign(new TypeError(message), { code: 'REMOTE_INVALID_ENVIRONMENT' });
}

function validateSshEndpoint(config) {
  if (config?.kind !== 'ssh') throw invalidEnvironment('Host key scans require an SSH environment');
  const port = config.port === undefined ? 22 : config.port;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw invalidEnvironment('SSH port must be an integer from 1 to 65535');
  }
  let { host } = config;
  if (typeof host !== 'string' || !host || host.length > 254 || host.includes('%')) {
    throw invalidEnvironment('SSH host must be a DNS name or an IP address without a port or scope');
  }
  if (host.startsWith('[') && host.endsWith(']') && isIP(host.slice(1, -1)) === 6) {
    host = host.slice(1, -1);
  }
  if (!isIP(host)) {
    const labels = host.replace(/\.$/, '').split('.');
    const dns = labels.every((label) => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label));
    // Exclude historical octal, hexadecimal, or shortened IPv4 spellings that getaddrinfo may interpret.
    const ambiguousIp = labels.every((label) => /^(?:\d+|0x[\da-f]+)$/i.test(label));
    if (!dns || ambiguousIp) {
      throw invalidEnvironment('SSH host must be a DNS name or an IP address without a port or scope');
    }
  }
  return { kind: 'ssh', host: host.toLowerCase(), port };
}

function isDistributionName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 256
    && name === name.trim() && !name.startsWith('-') && !/[\p{Cc}\\/"':*?<>|]/u.test(name);
}

function fingerprint(type, key) {
  if (!KEY_TYPES.has(type) || typeof key !== 'string' || key.length > 8192
      || !/^[A-Za-z0-9+/]+={0,2}$/.test(key)) return;
  const blob = Buffer.from(key, 'base64');
  if (blob.toString('base64') !== key) return;
  let offset = 0;
  function field() {
    if (offset + 4 > blob.length) return;
    const length = blob.readUInt32BE(offset);
    offset += 4;
    if (length > blob.length - offset) return;
    const value = blob.subarray(offset, offset + length);
    offset += length;
    return value;
  }
  if (!field()?.equals(Buffer.from(type))) return;
  if (type === 'ssh-ed25519') {
    if (field()?.length !== 32) return;
  } else if (type === 'ssh-rsa') {
    const exponent = field();
    const modulus = field();
    const positiveMpint = (value) => value?.length && value[0] < 128
      && (value[0] !== 0 || (value.length > 1 && value[1] >= 128));
    if (!positiveMpint(exponent) || !positiveMpint(modulus) || modulus.length < 128) return;
  } else {
    const curve = type.slice('ecdsa-sha2-'.length);
    if (!field()?.equals(Buffer.from(curve))) return;
    const point = field();
    const size = 1 + 2 * Math.ceil(Number(curve.slice('nistp'.length)) / 8);
    if (point?.length !== size || point[0] !== 4) return;
  }
  if (offset !== blob.length) return;
  return `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;
}

function validateTrust(trust) {
  const type = trust?.type;
  const key = trust?.key;
  const actual = fingerprint(type, key);
  if (!actual || actual !== trust?.fingerprint) {
    throw failure('REMOTE_HOST_KEY_INVALID', 'The SSH host key is invalid or does not match its SHA256 fingerprint');
  }
  return { type, key, fingerprint: actual };
}

/** Validate and copy only transport fields. An SSH environment without trust may be saved or scanned, not opened. */
export function validateEnvironment(config) {
  if (config?.kind === 'wsl') {
    if (!isDistributionName(config.distribution)) throw invalidEnvironment('Invalid WSL distribution name');
    return { kind: 'wsl', distribution: config.distribution };
  }
  if (config?.kind !== 'ssh') throw invalidEnvironment('Environment kind must be ssh or wsl');
  const result = validateSshEndpoint(config);
  const { user, identityFile, trust } = config;
  if (typeof user !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(user)) {
    throw invalidEnvironment('Invalid SSH account name');
  }
  result.user = user;
  if (identityFile !== undefined) {
    if (typeof identityFile !== 'string' || identityFile.length > 1024
        || /[%$\p{Cc}]/u.test(identityFile)
        || !(WINDOWS ? /^[A-Za-z]:[\\/]/.test(identityFile) : path.isAbsolute(identityFile))) {
      throw invalidEnvironment('SSH identity file must be an absolute local path without expansion tokens');
    }
    result.identityFile = identityFile;
  }
  if (trust !== undefined) result.trust = validateTrust(trust);
  return result;
}

function decodeWsl(buffer) {
  // wsl.exe commonly emits UTF-16LE (even under piped stdio and without a BOM).
  const wide = (buffer[0] === 0xff && buffer[1] === 0xfe) || buffer.includes(0);
  return buffer.toString(wide ? 'utf16le' : 'utf8').replace(/^\ufeff/, '');
}

function childEnvironment(ssh) {
  const env = {};
  if (WINDOWS) {
    for (const [key, value] of Object.entries(process.env)) {
      if (WINDOWS_ENV.has(key.toUpperCase())) env[key] = value;
    }
  }
  if (ssh) {
    env.LC_ALL = 'C';
    env.SSH_ASKPASS_REQUIRE = 'never';
    if (process.env.SSH_AUTH_SOCK && path.isAbsolute(process.env.SSH_AUTH_SOCK)) {
      env.SSH_AUTH_SOCK = process.env.SSH_AUTH_SOCK;
    }
  } else {
    // WSL falls back to the user's saved Windows PATH if PATH is absent.
    // Empty overrides avoid both Windows executables on Linux's PATH and WSLENV imports.
    env.PATH = '';
    env.WSLENV = '';
  }
  return env;
}

function systemCommand(name) {
  if (!WINDOWS) return `/usr/bin/${name}`;
  const system32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  return name === 'wsl' ? path.join(system32, 'wsl.exe') : path.join(system32, 'OpenSSH', `${name}.exe`);
}

function pythonBootstrap(source) {
  if (typeof source !== 'string' || !source || Buffer.byteLength(source) > SOURCE_LIMIT) {
    throw failure('REMOTE_INVALID_SOURCE', 'Expected nonempty static Python source of at most 256 KiB');
  }
  const encoded = deflateSync(source).toString('base64');
  const bootstrap = `import base64,zlib;exec(compile(zlib.decompress(base64.b64decode("${encoded}")).decode("utf-8"),"<dsh-remote-helper>","exec"))`;
  if (bootstrap.length > BOOTSTRAP_LIMIT) {
    throw failure('REMOTE_INVALID_SOURCE', 'Static Python helper exceeds the launch command-line limit');
  }
  return bootstrap;
}

function aborted(signal) {
  return Object.assign(failure('ABORT_ERR', 'Remote transport was aborted', { cause: signal.reason }), {
    name: 'AbortError',
  });
}

function checkAbort(signal) {
  if (signal !== undefined && !(signal instanceof AbortSignal)) throw new TypeError('Expected an AbortSignal');
  if (signal?.aborted) throw aborted(signal);
}

function closeLocally(child) {
  try {
    // `killed` only records a previously sent signal; it does not mean the process exited.
    child.kill('SIGKILL');
  } catch {
    // Still close our side of the pipes if the process is already gone or cannot be signaled.
  }
  child.stdin?.destroy();
  child.stdout?.destroy();
  child.stderr?.destroy();
}

function launch(spawn, command, args, { signal, cwd, ssh, capture, cleanup = NOOP } = {}) {
  checkAbort(signal);
  const child = spawn(systemCommand(command), args, {
    cwd, env: childEnvironment(ssh), shell: false, windowsHide: true,
    stdio: [capture ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
  // Any pipe errors before the async caller can subscribe must not become uncaught events.
  for (const stream of [child.stdin, child.stdout, child.stderr]) stream?.on('error', NOOP);
  const ready = new Promise((resolve, reject) => {
    let spawned = false;
    const onAbort = () => {
      reject(aborted(signal));
      closeLocally(child);
    };
    let abortListener;
    child.on('error', (error) => {
      if (!spawned) reject(signal?.aborted ? aborted(signal) : error);
    });
    child.once('spawn', () => {
      spawned = true;
      if (signal?.aborted) reject(aborted(signal));
      else resolve(child);
    });
    child.once('close', () => {
      abortListener?.[Symbol.dispose]();
      void cleanup();
      if (!spawned) {
        reject(signal?.aborted ? aborted(signal)
          : failure('REMOTE_TRANSPORT_FAILED', 'Remote process closed before starting'));
      }
    });
    if (signal) abortListener = addAbortListener(signal, onAbort);
  });
  return { child, ready };
}

function capture(spawn, command, args, { signal, label }) {
  const { child, ready } = launch(spawn, command, args, {
    signal, ssh: command !== 'wsl', capture: true,
  });
  return new Promise((resolve, reject) => {
    const stdout = [];
    const stderr = [];
    let bytes = 0;
    let finished = false;
    let abortListener;
    const finish = (error, result) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      abortListener?.[Symbol.dispose]();
      if (error) reject(error);
      else resolve(result);
    };
    const fail = (error) => {
      if (finished) return;
      finish(error);
      closeLocally(child);
    };
    const onAbort = () => finish(aborted(signal)); // launch() owns local termination on abort.
    const timer = setTimeout(() => fail(failure('REMOTE_TIMEOUT', `${label} timed out`)), CAPTURE_TIMEOUT);
    const collect = (chunks) => (chunk) => {
      if (finished) return;
      bytes += chunk.length;
      if (bytes > CAPTURE_LIMIT) {
        fail(failure('REMOTE_TRANSPORT_OUTPUT_LIMIT', `${label} returned too much output`));
      } else {
        chunks.push(chunk);
      }
    };
    child.stdout.on('data', collect(stdout));
    child.stderr.on('data', collect(stderr));
    child.stdout.once('error', fail);
    child.stderr.once('error', fail);
    child.on('error', fail);
    child.once('close', (code, exitSignal) => {
      void ready.then(() => finish(signal?.aborted ? aborted(signal) : null, {
        code, exitSignal, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr),
      }), finish);
    });
    void ready.catch(finish);
    if (signal) abortListener = addAbortListener(signal, onAbort);
  });
}

function checkExit(result, label, code, decode = (buffer) => buffer.toString('utf8')) {
  if (result.code === 0) return;
  const detail = decode(result.stderr).trim().slice(0, 1000);
  throw failure(code, `${label} failed (${result.exitSignal ?? `exit ${result.code}`})${detail ? `: ${detail}` : ''}`);
}

export class Transport {
  #knownHostsDir;
  #spawn;

  /** knownHostsDir is an optional trusted, absolute per-profile directory; pin files are disposable. */
  constructor({ knownHostsDir = tmpdir(), spawn = systemSpawn } = {}) {
    if (typeof knownHostsDir !== 'string' || !path.isAbsolute(knownHostsDir) || /\p{Cc}/u.test(knownHostsDir)) {
      throw new TypeError('knownHostsDir must be an absolute path');
    }
    if (typeof spawn !== 'function') throw new TypeError('spawn must be a function');
    this.#knownHostsDir = knownHostsDir;
    this.#spawn = spawn;
  }

  /** Read untrusted host key candidates from exactly the requested endpoint. Never records trust. */
  async scan(config, signal) {
    const { host, port } = validateSshEndpoint(config);
    const result = await capture(this.#spawn, 'ssh-keyscan', [
      '-T', '5', '-p', String(port), '-t', 'ed25519,ecdsa,rsa', '--', host,
    ], { signal, label: 'SSH host key scan' });
    checkExit(result, 'SSH host key scan', 'REMOTE_SSH_SCAN_FAILED');
    const source = port === 22 ? host : `[${host}]:${port}`;
    const keys = new Map();
    for (const line of result.stdout.toString('utf8').split(/\r?\n/)) {
      const [reportedHost, type, key, ...other] = line.trim().split(/[ \t]+/);
      if (reportedHost.toLowerCase() !== source || other.length) continue;
      const sha256 = fingerprint(type, key);
      if (sha256 && !keys.has(sha256)) keys.set(sha256, { type, key, fingerprint: sha256 });
    }
    return [...keys.values()];
  }

  /** Windows-only discovery. No distributions are available on other platforms. */
  async listWsl(signal) {
    checkAbort(signal);
    if (!WINDOWS) return [];
    const result = await capture(this.#spawn, 'wsl', ['--list', '--quiet'], { signal, label: 'WSL listing' });
    checkExit(result, 'WSL listing', 'REMOTE_WSL_LIST_FAILED', decodeWsl);
    return [...new Set(decodeWsl(result.stdout).split(/\r?\n/).filter(isDistributionName))];
  }

  /**
   * Return a piped ChildProcess after local spawn, not after authentication or Python startup.
   * The caller owns stdio and interprets subsequent close(code, signal), including nonzero exits.
   * Abort rejects during startup or kills locally and closes the pipes after startup; it doesn't
   * promise remote cleanup. Omit the signal if the protocol needs to attempt graceful shutdown first.
   */
  async open(config, source, { signal } = {}) {
    checkAbort(signal);
    const env = validateEnvironment(config);
    if (env.kind === 'ssh' && !env.trust) {
      throw failure('REMOTE_HOST_KEY_REQUIRED', 'Verify and pin the SSH host key before connecting');
    }
    if (env.kind === 'wsl' && !WINDOWS) {
      throw failure('REMOTE_WSL_UNSUPPORTED', 'WSL is only supported on Windows');
    }
    const bootstrap = pythonBootstrap(source);
    if (env.kind === 'wsl') {
      const { ready } = launch(this.#spawn, 'wsl', [
        '--distribution', env.distribution, '--cd', '~', '--exec', 'python3', '-I', '-u', '-c', bootstrap,
      ], { signal });
      const child = await ready;
      checkAbort(signal);
      return child;
    }

    await mkdir(this.#knownHostsDir, { recursive: true, mode: 0o700 });
    const root = await realpath(this.#knownHostsDir);
    if (!WINDOWS) {
      const parent = await stat(root);
      if ((parent.uid !== 0 && parent.uid !== process.getuid())
          || ((parent.mode & 0o022) && !(parent.mode & 0o1000))) {
        throw failure('REMOTE_UNSAFE_KNOWN_HOSTS_DIR', 'The SSH pin directory needs a trusted, protected parent');
      }
    }
    checkAbort(signal);
    const directory = await mkdtemp(path.join(root, 'ssh-'));
    let cleaning;
    const cleanup = () => cleaning ??= rm(directory, {
      recursive: true, force: true, maxRetries: 3, retryDelay: 50,
    }).catch(NOOP);
    try {
      const { type, key } = env.trust;
      // An isolated cwd and fixed alias avoid option/path expansions on config-derived values.
      await writeFile(path.join(directory, 'known_hosts'), `${HOST_ALIAS} ${type} ${key}\n`, {
        flag: 'wx', mode: 0o600,
      });
      const hostKeyAlgorithms = type === 'ssh-rsa' ? 'rsa-sha2-512,rsa-sha2-256' : type;
      const args = ['-F', 'none', '-T', ...SSH_OPTIONS.flatMap((option) => ['-o', option]),
        '-o', `HostKeyAlgorithms=${hostKeyAlgorithms}`, '-o', `IdentitiesOnly=${env.identityFile ? 'yes' : 'no'}`];
      if (env.identityFile) args.push('-i', env.identityFile);
      // The only remote command string is built from a fixed program and ASCII base64 payload.
      args.push('-p', String(env.port), '-l', env.user, '--', env.host, `exec python3 -I -u -c '${bootstrap}'`);
      const { ready } = launch(this.#spawn, 'ssh', args, { signal, cwd: directory, ssh: true, cleanup });
      const child = await ready;
      checkAbort(signal);
      return child;
    } catch (error) {
      await cleanup();
      throw error;
    }
  }
}
