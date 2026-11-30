"""One-shot Bash on the remote Linux account. Its input pipe is a lease."""

import base64
import json
import os
import posixpath
import selectors
import signal
import subprocess
import sys
import time


def emit(frame):
    sys.stdout.write(json.dumps(frame, separators=(',', ':')) + '\n')
    sys.stdout.flush()


def enter_workspace(root, cwd):
    for path in (root, cwd):
        if not path.startswith('/') or path.startswith('//') or posixpath.normpath(path) != path:
            raise ValueError('Expected an absolute canonical Linux directory')
    if posixpath.commonpath([root, cwd]) != root:
        raise ValueError('Command working directory is outside the registered workspace')
    flags = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY | os.O_CLOEXEC
    fd = os.open('/', flags)
    try:
        for part in cwd.split('/'):
            if part:
                next_fd = os.open(part, flags, dir_fd=fd)
                os.close(fd)
                fd = next_fd
        os.fchdir(fd)
    finally:
        os.close(fd)


def kill_group(proc, sig):
    try:
        os.killpg(proc.pid, sig)
    except ProcessLookupError:
        pass


def interrupted(*_):
    raise InterruptedError('Command transport interrupted')


def execute(req):
    timeout = req['timeoutMs']
    if type(timeout) is not int or not 1 <= timeout <= 600_000:
        raise ValueError('Invalid execution timeout')
    command = req['command']
    if not isinstance(command, str) or not command.strip() or '\0' in command or len(command.encode()) > 32768:
        raise ValueError('Invalid shell command')
    enter_workspace(req['root'], req['cwd'])
    env = {key: os.environ[key] for key in ('HOME', 'USER', 'LOGNAME', 'PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ') if key in os.environ}
    env.setdefault('PATH', os.defpath)
    proc = subprocess.Popen(['/bin/bash', '--noprofile', '--norc', '-c', command], stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True, env=env)
    deadline = time.monotonic() + timeout / 1000
    timed_out = False
    try:
        with selectors.DefaultSelector() as sel:
            sel.register(0, selectors.EVENT_READ, 'lease')
            sel.register(proc.stdout, selectors.EVENT_READ, 'stdout')
            sel.register(proc.stderr, selectors.EVENT_READ, 'stderr')
            stop_deadline = None
            while True:
                now = time.monotonic()
                # Keep the shell unreaped until the group has been signalled.
                exited = os.waitid(os.P_PID, proc.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is not None
                if stop_deadline is None and (exited or now >= deadline):
                    timed_out = not exited
                    if exited and len(sel.get_map()) == 1:
                        kill_group(proc, signal.SIGKILL)
                        break
                    kill_group(proc, signal.SIGTERM)
                    stop_deadline = now + 0.5
                if stop_deadline is not None and now >= stop_deadline:
                    kill_group(proc, signal.SIGKILL)
                    break
                for key, _ in sel.select(0.05):
                    chunk = os.read(key.fd, 8192)
                    if key.data == 'lease':
                        raise InterruptedError('Command caller disconnected')
                    if chunk:
                        emit({'stream': key.data, 'data': base64.b64encode(chunk).decode('ascii')})
                    else:
                        sel.unregister(key.fileobj)
        code = proc.wait(timeout=1)
        emit({'exitCode': code if code >= 0 else None, 'signal': -code if code < 0 else None, 'timedOut': timed_out})
    finally:
        if proc.returncode is None:
            kill_group(proc, signal.SIGKILL)
            try:
                proc.wait(timeout=1)
            except subprocess.TimeoutExpired:
                pass
        proc.stdout.close()
        proc.stderr.close()


if __name__ == '__main__':
    signal.signal(signal.SIGTERM, interrupted)
    signal.signal(signal.SIGHUP, interrupted)
    try:
        line = sys.stdin.buffer.readline(200_001)
        if len(line) > 200_000 or not line.endswith(b'\n'):
            raise ValueError('Invalid command request')
        execute(json.loads(line))
    except (ValueError, KeyError, OSError, subprocess.SubprocessError) as error:
        try:
            emit({'error': str(error)[:400]})
        except (BrokenPipeError, InterruptedError):
            pass
        sys.exit(1)
