import { addAbortListener } from 'node:events';
import { readFile } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import { RemoteError } from './coordinates.js';

let source;
const OUTPUT_LIMIT = 16 * 1024;

export function checkCommand(command, timeoutMs) {
  if (typeof command !== 'string' || !command.trim() || /[\0\uD800-\uDFFF]/u.test(command) || Buffer.byteLength(command) > 32 * 1024) {
    throw new RemoteError('REMOTE_BAD_COMMAND', 'A nonempty command of at most 32 KiB is required.');
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000) {
    throw new RemoteError('REMOTE_BAD_TIMEOUT', 'timeout_ms must be an integer from 1 to 600000.');
  }
}

export async function runCommand(transport, environment, { command, root, cwd, timeoutMs = 60_000, signal, onOutput, beforeSend }) {
  checkCommand(command, timeoutMs);
  signal?.throwIfAborted();
  const connect = new AbortController();
  const connectTimer = setTimeout(() => connect.abort(new RemoteError('REMOTE_CONNECT_TIMEOUT', 'Remote transport did not start in time.')), 15_000);
  const listener = signal && addAbortListener(signal, () => connect.abort(signal.reason));
  let child;
  try {
    const program = await (source ??= readFile(new URL('./command.py', import.meta.url), 'utf8'));
    connect.signal.throwIfAborted();
    child = await transport.open(environment, program, { signal: connect.signal });
  } finally {
    clearTimeout(connectTimer);
    listener?.[Symbol.dispose]();
  }
  return new Promise((resolve, reject) => {
    let failure;
    let exit;
    let pending = '';
    let diagnostics = '';
    let killTimer;
    let abortListener;
    const decoder = { stdout: new StringDecoder(), stderr: new StringDecoder() };
    const output = { stdout: '', stderr: '' };
    let truncated = false;

    function cleanup() {
      clearTimeout(timer);
      clearTimeout(killTimer);
      abortListener?.[Symbol.dispose]();
    }
    function stop(error) {
      if (failure) return;
      failure = error;
      if (!child.stdin.destroyed) child.stdin.end();
      killTimer = setTimeout(() => {
        try { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }
        catch { /* The helper also treats closure of its lease as cancellation. */ }
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
        cleanup();
        reject(failure);
      }, 2_000);
    }
    const cancelled = () => stop(new RemoteError('REMOTE_COMMAND_CANCELLED', 'Remote command was cancelled; completed effects are not undone.'));
    const timer = setTimeout(() => stop(new RemoteError('REMOTE_COMMAND_TIMEOUT', 'The remote command did not report its outcome before the deadline. Do not assume it did not run.')), timeoutMs + 20_000);
    function append(channel, text) {
      if (!text) return;
      onOutput?.(channel, text);
      const combined = output[channel] + text;
      if (combined.length > OUTPUT_LIMIT) truncated = true;
      const start = Math.max(0, combined.length - OUTPUT_LIMIT);
      const low = combined.charCodeAt(start);
      output[channel] = combined.slice(start > 0 && low >= 0xdc00 && low <= 0xdfff ? start + 1 : start);
    }
    child.stderr.on('data', chunk => { if (diagnostics.length < 2048) diagnostics += chunk.toString().slice(0, 2048 - diagnostics.length); });
    child.stdout.on('data', chunk => {
      if (failure) return;
      try {
        pending += chunk.toString('latin1');
        let newline;
        while ((newline = pending.indexOf('\n')) >= 0) {
          const raw = pending.slice(0, newline);
          pending = pending.slice(newline + 1);
          if (raw.length > 16_384 || /[^\x20-\x7e]/u.test(raw) || exit) throw new Error('Unexpected output frame');
          const frame = JSON.parse(raw);
          if (!frame || Object.getPrototypeOf(frame) !== Object.prototype) throw new Error('Expected a JSON object');
          if (frame.stream === 'stdout' || frame.stream === 'stderr') {
            if (typeof frame.data !== 'string') throw new Error('Invalid output encoding');
            const data = Buffer.from(frame.data, 'base64');
            if (data.toString('base64') !== frame.data) throw new Error('Invalid output encoding');
            append(frame.stream, decoder[frame.stream].write(data));
          } else if (typeof frame.error === 'string') {
            stop(new RemoteError('REMOTE_COMMAND_FAILED', frame.error.slice(0, 400)));
            return;
          } else if ((frame.exitCode === null || (Number.isInteger(frame.exitCode) && frame.exitCode >= 0 && frame.exitCode <= 255))
            && (frame.signal === null || (Number.isInteger(frame.signal) && frame.signal > 0))
            && (frame.exitCode === null) !== (frame.signal === null) && typeof frame.timedOut === 'boolean') {
            exit = { exitCode: frame.exitCode, signal: frame.signal, timedOut: frame.timedOut };
          } else throw new Error('Invalid completion frame');
        }
        if (pending.length > 16_384) throw new Error('Oversized output frame');
      } catch {
        stop(new RemoteError('REMOTE_COMMAND_PROTOCOL', 'Remote command output was interrupted or invalid; the outcome may be unknown.'));
      }
    });
    const disconnected = () => new RemoteError('REMOTE_COMMAND_DISCONNECTED', 'Remote command did not confirm completion. It may have run.');
    const broken = () => stop(disconnected());
    child.on('error', broken);
    child.stdout.on('error', broken);
    child.stderr.on('error', broken);
    child.stdin.on('error', error => { if (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_DESTROYED') broken(); });
    child.once('exit', () => child.stdin.end());
    child.once('close', code => {
      cleanup();
      if (failure) return reject(failure);
      if (code !== 0 || !exit || pending) {
        // Only report known categories. Raw SSH stderr can contain private-key paths.
        const hint = diagnostics.replaceAll('\0', '');
        if (/host key verification failed|remote host identification has changed/i.test(hint)) {
          return reject(new RemoteError('REMOTE_HOST_KEY_CHANGED', 'SSH host key verification failed. Check the saved host fingerprint.'));
        }
        if (code === 255 && /permission denied|authentication fail/i.test(hint)) {
          return reject(new RemoteError('REMOTE_AUTH_FAILED', 'SSH authentication failed. Check the configured user and key or agent.'));
        }
        if (/python3.*(?:not found|no such file)/i.test(hint)) {
          return reject(new RemoteError('REMOTE_PYTHON_UNAVAILABLE', 'Python 3 is not available in the remote environment.'));
        }
        return reject(disconnected());
      }
      try {
        for (const channel of ['stdout', 'stderr']) append(channel, decoder[channel].end());
        return resolve({ ...output, ...exit, truncated });
      } catch (error) {
        return reject(error);
      }
    });
    if (signal?.aborted) cancelled();
    else {
      if (signal) abortListener = addAbortListener(signal, cancelled);
      try { beforeSend?.(); }
      catch (error) { stop(error); return; }
      child.stdin.write(`${JSON.stringify({ command, root, cwd, timeoutMs })}\n`);
    }
  });
}
