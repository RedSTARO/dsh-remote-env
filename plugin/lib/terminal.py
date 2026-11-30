"""One Linux PTY per transport. stdout is the protocol; shell stdio is the PTY."""

import base64
import collections
import errno
import fcntl
import json
import os
import select
import signal
import struct
import termios
import time

MAX_FRAME = 100 * 1024
MAX_WRITE = 16 * 1024
MAX_INPUT = 256 * 1024
MAX_CONTROLS = 32
MAX_OUTPUT = 128 * 1024
DATA_SIZE = 8192
START_TIMEOUT = 12
IDLE_TIMEOUT = 135  # Host expires a terminal sooner and renews this via ping.
MAX_LIFETIME = 4 * 60 * 60
TERMINATION_GRACE = 0.25
FLUSH_GRACE = 0.35
BROKEN = select.POLLHUP | select.POLLERR | select.POLLNVAL
stopping = False


class Fault(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


class Disconnected(Exception):
    pass


def protocol(message="Invalid terminal control frame."):
    return Fault("TERMINAL_PROTOCOL_ERROR", message)


def stop(_number, _frame):
    global stopping
    stopping = True


def close_fd(fd):
    if fd is not None:
        os.close(fd)


def decode(line):
    try:
        frame = json.loads(line.decode("utf-8"))
    except (ValueError, RecursionError):
        raise protocol() from None
    if not isinstance(frame, dict):
        raise protocol()
    return frame


def size(frame):
    cols, rows = frame.get("cols"), frame.get("rows")
    if type(cols) is not int or type(rows) is not int or not (1 <= cols <= 500 and 1 <= rows <= 300):
        raise protocol("Invalid terminal dimensions.")
    return struct.pack("HHHH", rows, cols, 0, 0)


def enter_cwd(cwd):
    # Pin every component with openat/O_NOFOLLOW, then fchdir the resulting
    # descriptor. realpath followed by chdir would allow a symlink swap.
    code = "TERMINAL_CWD"
    if not isinstance(cwd, str) or not cwd.startswith("/") or "\0" in cwd:
        raise Fault(code, "A canonical absolute workspace directory is required.")
    parts = [] if cwd == "/" else cwd[1:].split("/")
    if any(part in ("", ".", "..") for part in parts):
        raise Fault(code, "A canonical absolute workspace directory is required.")
    flags = os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    fd = None
    try:
        fd = os.open("/", flags)
        for part in parts:
            child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        os.fchdir(fd)
        if os.getcwd() != cwd:
            raise NotADirectoryError(cwd)
    except (OSError, ValueError):
        raise Fault(code, "Workspace root changed, is not a direct directory, or is inaccessible.") from None
    finally:
        close_fd(fd)


def shell(cwd, master, slave, status_r, status_w):
    try:
        for number in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT, signal.SIGPIPE):
            signal.signal(number, signal.SIG_DFL)
        os.close(master)
        os.close(status_r)
        os.setsid()
        fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
        enter_cwd(cwd)
        for fd in (0, 1, 2):
            os.dup2(slave, fd)
        os.close(slave)
        env = os.environ.copy()
        env.update(TERM="dumb")
        # Do not implicitly source an ENV hook that may enable job control.
        env.pop("ENV", None)
        env.pop("BASH_ENV", None)
        os.execve("/bin/sh", ["/bin/sh", "+m", "-i"], env)
    except Fault:
        os.write(status_w, b"cwd")
    except (OSError, ValueError):
        os.write(status_w, b"exec")
    finally:
        os._exit(127)


def kill_group(pid, number):
    # Do not reap the leader until the final signal: its PID must not be reused.
    try:
        os.killpg(pid, number)
    except ProcessLookupError:
        try:
            os.kill(pid, number)  # fork succeeded but setsid may not have run yet.
        except ProcessLookupError:
            pass


class Bridge:
    def __init__(self):
        self.deadline = time.monotonic() + START_TIMEOUT
        self.last_control = 0
        self.inbuf = bytearray()
        self.outbuf = bytearray()
        self.controls = collections.deque()
        self.control_bytes = 0
        self.pid = self.master = self.status_fd = None
        self.ready = self.pty_eof = self.output_broken = False

    def receive(self):
        try:
            data = os.read(0, DATA_SIZE)
        except BlockingIOError:
            return
        if not data:
            raise Disconnected()
        self.inbuf.extend(data)

    def frames(self):
        while True:
            nl = self.inbuf.find(b"\n")
            if nl < 0:
                if len(self.inbuf) > MAX_FRAME:
                    raise protocol("Terminal control frame exceeds its size limit.")
                return
            if nl > MAX_FRAME:
                raise protocol("Terminal control frame exceeds its size limit.")
            frame = decode(self.inbuf[:nl])
            del self.inbuf[:nl + 1]
            yield frame

    def emit(self, kind, **values):
        frame = (json.dumps(dict(type=kind, **values), separators=(",", ":")) + "\n").encode("ascii")
        if len(self.outbuf) + len(frame) > MAX_OUTPUT:
            raise protocol("Terminal protocol output is backed up.")
        self.outbuf.extend(frame)

    def flush(self, event):
        if event & BROKEN:
            self.output_broken = True
            raise Disconnected()
        if self.outbuf:
            try:
                count = os.write(1, self.outbuf)
            except BlockingIOError:
                return
            except BrokenPipeError:
                self.output_broken = True
                raise Disconnected() from None
            del self.outbuf[:count]

    def start_request(self):
        watcher = select.poll()
        watcher.register(0, select.POLLIN)
        watcher.register(1, 0)
        while not stopping and time.monotonic() < self.deadline:
            for fd, event in watcher.poll(100):
                if fd == 1 or event & BROKEN:
                    raise Disconnected()
                self.receive()
                frame = next(self.frames(), None)
                if frame is not None:
                    if frame.get("op") != "start" or self.inbuf:
                        raise protocol("Expected one terminal start frame.")
                    return frame
        if stopping:
            raise Disconnected()
        raise Fault("TERMINAL_START_TIMEOUT", "Terminal start timed out.")

    def launch(self, frame):
        dimension = size(frame)
        cwd = frame.get("cwd")
        master = slave = status_r = status_w = None
        try:
            master, slave = os.openpty()
            os.set_blocking(master, False)
            fcntl.ioctl(slave, termios.TIOCSWINSZ, dimension)
            status_r, status_w = os.pipe2(os.O_CLOEXEC | os.O_NONBLOCK)
            pid = os.fork()
            if pid == 0:
                shell(cwd, master, slave, status_r, status_w)
            self.pid, self.master, self.status_fd = pid, master, status_r
        finally:
            close_fd(slave)
            close_fd(status_w)
            if self.pid is None:
                close_fd(master)
                close_fd(status_r)

    def read_shell(self):
        try:
            data = os.read(self.master, DATA_SIZE)
        except BlockingIOError:
            return
        except OSError as exc:
            if exc.errno != errno.EIO:  # Linux PTYs report EIO at slave EOF.
                raise
            data = b""
        if data:
            self.emit("data", data=base64.b64encode(data).decode("ascii"))
        else:
            self.pty_eof = True

    def accept(self, frame):
        op = frame.get("op")
        if op == "close":
            return False
        if not self.ready:
            raise protocol("Terminal controls arrived before the shell was ready.")
        if op == "ping":
            return True
        serial = frame.get("id")
        if type(serial) is not int or not self.last_control < serial <= 2**53 - 1:
            raise protocol("Invalid or repeated terminal control ID.")
        self.last_control = serial
        if op == "write":
            text = frame.get("data")
            try:
                data = text.encode("utf-8") if isinstance(text, str) else b""
            except UnicodeError:
                data = b""
            if not 0 < len(data) <= MAX_WRITE:
                raise protocol("Invalid terminal input size or encoding.")
        elif op == "resize":
            data = size(frame)
        else:
            raise protocol("Unknown terminal control.")
        if len(self.controls) >= MAX_CONTROLS or self.control_bytes + len(data) > MAX_INPUT:
            raise protocol("Too many pending terminal controls.")
        self.controls.append((serial, op, memoryview(data)))
        self.control_bytes += len(data)
        return True

    def deliver(self):
        while self.controls and not self.pty_eof:
            serial, op, data = self.controls[0]
            try:
                if op == "write":
                    count = os.write(self.master, data)
                else:
                    fcntl.ioctl(self.master, termios.TIOCSWINSZ, data.tobytes())
                    count = len(data)
            except BlockingIOError:
                return
            except OSError as exc:
                if exc.errno != errno.EIO:
                    raise
                self.pty_eof = True
                return
            self.control_bytes -= count
            if count < len(data):
                self.controls[0] = (serial, op, data[count:])
                return
            self.controls.popleft()
            self.emit("ack", id=serial)

    def serve(self):
        frame = self.start_request()
        if stopping:
            return None
        self.launch(frame)
        started = last_seen = time.monotonic()
        while not stopping:
            now = time.monotonic()
            if not self.ready and now >= self.deadline:
                raise Fault("TERMINAL_START_TIMEOUT", "Terminal shell did not start in time.")
            if now - last_seen >= IDLE_TIMEOUT or now - started >= MAX_LIFETIME:
                raise Fault("TERMINAL_EXPIRED", "Terminal lease expired.")
            if self.ready:
                status = os.waitid(os.P_PID, self.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT)
                if status is not None:
                    return status.si_status if status.si_code == os.CLD_EXITED else 128 + status.si_status
            watch = select.poll()
            watch.register(0, select.POLLIN)
            watch.register(1, select.POLLOUT if self.outbuf else 0)
            if self.status_fd is not None:
                watch.register(self.status_fd, select.POLLIN)
            if self.ready and not self.pty_eof:
                mask = select.POLLIN if len(self.outbuf) <= MAX_OUTPUT - 16 * 1024 else 0
                if self.controls:
                    mask |= select.POLLOUT
                if mask:
                    watch.register(self.master, mask)
            for fd, event in watch.poll(100):
                if fd == 0:
                    self.receive()
                    for control in self.frames():
                        if not self.accept(control):
                            return None
                        last_seen = time.monotonic()
                elif fd == 1:
                    self.flush(event)
                elif fd == self.status_fd:
                    failed = os.read(fd, 128)
                    if failed == b"cwd":
                        raise Fault("TERMINAL_CWD", "Workspace root changed, is not a direct directory, or is inaccessible.")
                    if failed:
                        raise Fault("TERMINAL_START_FAILED", "Could not start the remote shell (/bin/sh).")
                    os.close(fd)
                    self.status_fd = None
                    self.ready = True
                    self.emit("ready")
                elif event & (select.POLLIN | BROKEN) and len(self.outbuf) <= MAX_OUTPUT - 16 * 1024:
                    self.read_shell()
            self.deliver()
        return None

    def shutdown(self, final):
        # Shut down even when PTY input or transport stdout is backpressured.
        # The shell and ordinary subprocesses are in one group; this is not a
        # sandbox for processes that deliberately change groups or sessions.
        if self.pid is not None:
            kill_group(self.pid, signal.SIGHUP)
            until = time.monotonic() + TERMINATION_GRACE
            try:
                while time.monotonic() < until:
                    poll = select.poll()
                    if not self.output_broken:
                        poll.register(1, select.POLLOUT if self.outbuf else 0)
                        if self.ready and not self.pty_eof and len(self.outbuf) <= MAX_OUTPUT - 16 * 1024:
                            poll.register(self.master, select.POLLIN)
                    for fd, event in poll.poll(25):
                        if fd == 1:
                            try:
                                self.flush(event)
                            except Disconnected:
                                pass
                        else:
                            self.read_shell()
            finally:
                kill_group(self.pid, signal.SIGKILL)
                close_fd(self.master)
                close_fd(self.status_fd)
        until = time.monotonic() + FLUSH_GRACE
        if final is not None and not self.output_broken:
            try:
                self.emit(final[0], **final[1])
            except Fault:
                pass  # A failed transport must not extend the cleanup deadline.
        while time.monotonic() < until:
            if self.pid is not None and os.waitpid(self.pid, os.WNOHANG)[0]:
                self.pid = None
            if (not self.outbuf or self.output_broken) and self.pid is None:
                break
            poll = select.poll()
            if self.outbuf and not self.output_broken:
                poll.register(1, select.POLLOUT)
            for _, event in poll.poll(25):
                try:
                    self.flush(event)
                except Disconnected:
                    pass


def main():
    bridge = Bridge()
    final = None
    exit_code = 0
    try:
        for number in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT):
            signal.signal(number, stop)
        os.set_blocking(0, False)
        os.set_blocking(1, False)
        code = bridge.serve()
        if code is not None:
            final = ("exit", {"code": code})
    except Disconnected:
        pass
    except Fault as exc:
        final = ("error", {"code": exc.code, "message": str(exc)})
        exit_code = 1
    except (OSError, ValueError):
        final = ("error", {"code": "TERMINAL_START_FAILED" if not bridge.ready else "TERMINAL_IO_ERROR",
                           "message": "Remote PTY operation failed."})
        exit_code = 1
    finally:
        bridge.shutdown(final)
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
