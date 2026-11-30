# One bounded JSON request and one JSON response, over a POSIX Python 3 process's pipes.
import bisect
import contextlib
import errno
import fcntl
import fnmatch
import hashlib
import io
import json
import os
import re
import secrets
import shutil
import signal
import stat
import subprocess
import sys
import time

MAX_INPUT = 4 * 1024 * 1024
MAX_OUTPUT = 2 * 1024 * 1024
MAX_FILE = 2 * 1024 * 1024
MAX_PATH = 4096
MAX_READ_PAGE = 128 * 1024
MAX_RESULTS = 200
RESULT_BYTES = 512 * 1024
MAX_ENTRIES = 20_000
MAX_DEPTH = 48
MAX_GREP_BYTES = 16 * 1024 * 1024
MAX_PATCH_FILES = 32
MAX_PATCH_LINES = 12_000
MAX_PATCH_BYTES = 8 * 1024 * 1024
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_NOCTTY
UNSET = object()


class Fault(Exception):
    def __init__(self, code, message, path=None, **extra):
        super().__init__(message)
        self.error = {"code": code, "message": message, **extra}
        if path is not None:
            self.error["path"] = path


def os_fault(error, path=None):
    name = errno.errorcode.get(error.errno, "EIO")
    if name == "ELOOP":
        return Fault("FS_SYMLINK", "Symbolic links are not followed in the workspace.", path, errno=name)
    return Fault("FS_" + name, error.strerror or name, path, errno=name)


def invalid(message):
    return Fault("FS_INVALID_ARGUMENT", message)


def stale(path):
    return Fault("FS_STALE_VERSION", "The file changed or no longer satisfies the expected version.", path)


def changed_root(path):
    return Fault("FS_ROOT_CHANGED", "The registered workspace root no longer names the same non-symlink directory.", path)


def not_file(path):
    return Fault("FS_NOT_REGULAR_FILE", "Only regular files are supported.", path)


def utf8(text):
    try:
        return text.encode("utf-8")
    except UnicodeError:
        raise invalid("Expected Unicode text that can be encoded as UTF-8.") from None


def string(value, name, *, empty=False, byte_limit=MAX_FILE):
    if not isinstance(value, str) or (not empty and not value) or "\0" in value:
        raise invalid(f"{name} must be {'a' if empty else 'a nonempty'} string without NUL characters.")
    if len(utf8(value)) > byte_limit:
        raise Fault("FS_TOO_LARGE", f"{name} exceeds its byte limit.")
    return value


def integer(value, name, low, high):
    if type(value) is not int or not low <= value <= high:
        raise invalid(f"{name} must be an integer between {low} and {high}.")
    return value


def version(info):
    if info is None:
        return None
    key = (info.st_dev, info.st_ino, info.st_mode, info.st_size, info.st_mtime_ns, info.st_ctime_ns)
    return "v1:" + hashlib.sha256(repr(key).encode("ascii")).hexdigest()


def same_inode(a, b):
    return (a.st_dev, a.st_ino) == (b.st_dev, b.st_ino)


def check_version(info, expected, path):
    if expected is not UNSET and version(info) != expected:
        raise stale(path)


def expected_version(args, *, creating=False):
    value = args.get("expectedVersion", UNSET)
    if value is not UNSET and not (creating and value is None):
        string(value, "expectedVersion", byte_limit=256)
    return value


def normalized(path):
    return "/" + os.path.normpath(path).lstrip("/")


def ensure_inside(root, path):
    if path != root and not path.startswith(root.rstrip("/") + "/"):
        raise Fault("FS_OUTSIDE_WORKSPACE", "The path is outside the remote workspace.", path)


def path_arg(value, label="path"):
    return string(value, label, byte_limit=MAX_PATH)


def os_stat(fd, leaf, path, *, absent=False):
    try:
        info = os.stat(leaf, dir_fd=fd, follow_symlinks=False)
    except FileNotFoundError as error:
        if absent:
            return None
        raise os_fault(error, path) from None
    except OSError as error:
        raise os_fault(error, path) from None
    if stat.S_ISLNK(info.st_mode):
        raise Fault("FS_SYMLINK", "Symbolic links are not followed in the workspace.", path)
    return info


def walk_directory(start_fd, components, label):
    fd = os.dup(start_fd)
    try:
        for name in components:
            try:
                child = os.open(name, DIR_FLAGS, dir_fd=fd)
            except OSError as error:
                # Linux reports ENOTDIR for O_DIRECTORY | O_NOFOLLOW on a link.
                if error.errno in (errno.ELOOP, errno.ENOTDIR):
                    os_stat(fd, name, label)
                raise os_fault(error, label) from None
            os.close(fd)
            fd = child
        return fd
    except BaseException:
        os.close(fd)
        raise


def open_absolute_directory(path):
    fd = os.open("/", DIR_FLAGS)
    try:
        return walk_directory(fd, path.strip("/").split("/") if path != "/" else (), path)
    finally:
        os.close(fd)


class Workspace:
    def __init__(self, root, cwd):
        self.root = root
        self.fd = None
        if root is not None:
            path_arg(root, "root")
            if not root.startswith("/") or normalized(root) != root:
                raise invalid("root must be the registered canonical absolute path.")
            self.fd = self.open_root()
        try:
            self.cwd = self.absolute(cwd, root or os.path.expanduser("~")) if cwd is not None else root or os.path.expanduser("~")
            if cwd is not None and root is not None:
                with self.directory(self.cwd):
                    pass
        except BaseException:
            self.close()
            raise

    def close(self):
        if self.fd is not None:
            os.close(self.fd)
            self.fd = None

    def open_root(self):
        try:
            return open_absolute_directory(self.root)
        except Fault as error:
            if error.error["code"] in ("FS_SYMLINK", "FS_ENOENT", "FS_ENOTDIR"):
                raise changed_root(self.root) from None
            raise

    def absolute(self, value, base=None):
        path_arg(value)
        value = os.path.expanduser(value) if value == "~" or value.startswith("~/") else value
        path = normalized(os.path.join(base or self.cwd, value))
        path_arg(path)
        if self.root is not None:
            ensure_inside(self.root, path)
        else:
            # Trusted setup UI may select a symlink. Registration receives the canonical target.
            try:
                path = os.path.realpath(path)
            except OSError as error:
                raise os_fault(error, path) from None
            path_arg(path)
        return path

    def open_directory(self, path, fd=None):
        if self.root is None:
            return open_absolute_directory(path)
        tail = path[len(self.root.rstrip("/")):].lstrip("/")
        return walk_directory(self.fd if fd is None else fd, tail.split("/") if tail else (), path)

    @contextlib.contextmanager
    def directory(self, path):
        fd = self.open_directory(path)
        try:
            yield fd
        finally:
            os.close(fd)

    @contextlib.contextmanager
    def parent(self, path):
        if path in (self.root, "/"):
            raise not_file(path)
        parent, leaf = os.path.split(path)
        with self.directory(parent) as fd:
            yield fd, leaf

    def info(self, path):
        if path in (self.root, "/"):
            with self.directory(path) as fd:
                return os.fstat(fd)
        with self.parent(path) as (fd, leaf):
            return os_stat(fd, leaf, path)

    def verify_parent(self, path, fd):
        # A pathname check alone is not sufficient: all actual I/O remains anchored to fd.
        # Re-open the canonical root and parent on the publication path to detect renames.
        fresh_root = self.open_root()
        try:
            if not same_inode(os.fstat(self.fd), os.fstat(fresh_root)):
                raise changed_root(self.root)
            fresh_parent = self.open_directory(os.path.dirname(path), fresh_root)
            try:
                if not same_inode(os.fstat(fd), os.fstat(fresh_parent)):
                    raise stale(path)
            finally:
                os.close(fresh_parent)
        finally:
            os.close(fresh_root)


@contextlib.contextmanager
def mutation_parent(ws, path, expected):
    try:
        with ws.parent(path) as target:
            yield target
    except Fault as error:
        if expected is not None and expected is not UNSET and error.error["code"] == "FS_ENOENT":
            raise stale(path) from None
        raise


def regular_stat(fd, leaf, path, *, absent=False):
    info = os_stat(fd, leaf, path, absent=absent)
    if info is not None and not stat.S_ISREG(info.st_mode):
        raise not_file(path)
    return info


def read_text(fd, leaf, path, *, on_bytes=None):
    before = regular_stat(fd, leaf, path)
    if before.st_size > MAX_FILE:
        raise Fault("FS_TOO_LARGE", "The file exceeds the remote UTF-8 text limit.", path)
    try:
        raw_fd = os.open(leaf, FILE_FLAGS, dir_fd=fd)
        with os.fdopen(raw_fd, "rb") as handle:
            loaded = os.fstat(handle.fileno())
            if not stat.S_ISREG(loaded.st_mode):
                raise not_file(path)
            if version(before) != version(loaded):
                raise stale(path)
            data = handle.read(MAX_FILE + 1)
            if on_bytes is not None:
                on_bytes(len(data))
            if version(loaded) != version(os.fstat(handle.fileno())):
                raise stale(path)
    except OSError as error:
        raise os_fault(error, path) from None
    if len(data) > MAX_FILE:
        raise Fault("FS_TOO_LARGE", "The file exceeds the remote UTF-8 text limit.", path)
    try:
        if b"\0" in data:
            raise UnicodeError()
        return data.decode("utf-8"), loaded
    except UnicodeError:
        raise Fault("FS_NOT_UTF8", "The file is not UTF-8 text.", path) from None


@contextlib.contextmanager
def commit_lock(fd):
    # Cooperating helper requests (including overlapping workspace roots) serialize by parent inode.
    # POSIX does not provide compare-and-swap rename against an unrelated process's writes.
    fcntl.flock(fd, fcntl.LOCK_EX)
    try:
        yield
    finally:
        fcntl.flock(fd, fcntl.LOCK_UN)


def publish(ws, fd, leaf, path, data, expected, mode=None):
    with commit_lock(fd):
        info = regular_stat(fd, leaf, path, absent=True)
        check_version(info, expected, path)
        if mode is None:
            if info is not None:
                mode = info.st_mode
            else:
                mask = os.umask(0)
                os.umask(mask)
                mode = 0o666 & ~mask
        temp = ".dsh-remote-" + secrets.token_hex(12)
        temp_fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=fd)
        try:
            with os.fdopen(temp_fd, "wb") as stream:
                stream.write(data)
                stream.flush()
                os.fchmod(stream.fileno(), mode & 0o777)
                os.fsync(stream.fileno())
                ws.verify_parent(path, fd)
                check_version(regular_stat(fd, leaf, path, absent=True), version(info), path)
                if info is None:
                    # The create-only precondition remains atomic even with non-cooperating writers.
                    try:
                        os.link(temp, leaf, src_dir_fd=fd, dst_dir_fd=fd, follow_symlinks=False)
                    except FileExistsError:
                        raise stale(path) from None
                    os.unlink(temp, dir_fd=fd)
                else:
                    os.replace(temp, leaf, src_dir_fd=fd, dst_dir_fd=fd)
                return version(os.fstat(stream.fileno()))
        finally:
            with contextlib.suppress(FileNotFoundError):
                os.unlink(temp, dir_fd=fd)


def remove(ws, fd, leaf, path, expected):
    with commit_lock(fd):
        ws.verify_parent(path, fd)
        check_version(regular_stat(fd, leaf, path, absent=True), expected, path)
        os.unlink(leaf, dir_fd=fd)


def stat_path(ws, args):
    path = ws.absolute(path_arg(args.get("file_path"), "file_path"))
    info = ws.info(path)
    if stat.S_ISDIR(info.st_mode):
        kind = "directory"
    elif stat.S_ISREG(info.st_mode):
        kind = "file"
    else:
        raise not_file(path)
    return {"path": path, "kind": kind, "version": version(info), "size": info.st_size}


def read_path(ws, args, *, preview=False):
    path = ws.absolute(path_arg(args.get("file_path"), "file_path"))
    offset = integer(args.get("offset", 1), "offset", 1, 2**53 - 1)
    max_lines = 5000 if preview else 2000
    limit = integer(args.get("limit", max_lines if preview else 200), "limit", 1, max_lines)
    with ws.parent(path) as (fd, leaf):
        text, info = read_text(fd, leaf, path)
    # The native preview counts only LF as a line break and its UTF-8 decoder
    # consumes the initial BOM. Leave the model-facing read format unchanged.
    if preview and text.startswith("\ufeff"):
        text = text[1:]
    total = 0
    page = []
    remaining = MAX_READ_PAGE
    line_truncated = False
    for total, line in enumerate(io.StringIO(text, newline="\n" if preview else ""), 1):
        if total < offset or not remaining or len(page) >= limit:
            continue
        data = utf8(line)
        if len(data) <= remaining:
            page.append(line)
            remaining -= len(data)
        else:
            if not page:
                page.append(data[:remaining].decode("utf-8", "ignore"))
                line_truncated = True
            remaining = 0
    end = offset + len(page) - 1
    return {"path": path, "version": version(info), "text": "".join(page), "startLine": offset,
            "endLine": end, "totalLines": total, "truncated": end < total or line_truncated,
            **({"size": info.st_size} if preview else {}),
            **({"lineTruncated": True} if line_truncated else {})}


def preview_path(ws, args):
    return read_path(ws, args, preview=True)


def write_path(ws, args):
    path = ws.absolute(path_arg(args.get("file_path"), "file_path"))
    data = utf8(string(args.get("content"), "content", empty=True))
    expected = expected_version(args, creating=True)
    try:
        with mutation_parent(ws, path, expected) as (fd, leaf):
            result = publish(ws, fd, leaf, path, data, expected)
    except OSError as error:
        raise os_fault(error, path) from None
    return {"path": path, "version": result}


def lf(text):
    return text.replace("\r\n", "\n").replace("\r", "\n")


def edit_path(ws, args):
    path = ws.absolute(path_arg(args.get("file_path"), "file_path"))
    old = lf(string(args.get("old_string"), "old_string"))
    new = lf(string(args.get("new_string"), "new_string", empty=True))
    replace_all = args.get("replace_all", False)
    if type(replace_all) is not bool:
        raise invalid("replace_all must be a boolean.")
    expected = expected_version(args)
    try:
        with mutation_parent(ws, path, expected) as (fd, leaf):
            initial = regular_stat(fd, leaf, path, absent=True)
            check_version(initial, expected, path)
            text, info = read_text(fd, leaf, path)
            check_version(info, expected, path)
            normal = lf(text)
            count = normal.count(old)
            if not count:
                raise Fault("FS_EDIT_NOT_FOUND", "old_string was not found in the file.", path)
            if count != 1 and not replace_all:
                raise Fault("FS_EDIT_MULTIPLE_MATCHES", "old_string has multiple matches; provide more context or set replace_all.", path)
            default_eol = re.search(r"\r\n|\r|\n", text)
            # Map normalized offsets back to the original text, so untouched mixed line endings stay byte-identical.
            crlfs = [match.start() - index for index, match in enumerate(re.finditer(r"\r\n", text))]
            cursor = raw_cursor = size = 0
            out = io.BytesIO()
            out.write(b"")
            while cursor < len(normal):
                found = normal.find(old, cursor)
                if found < 0:
                    break
                cursor = found + len(old)
                begin = found + bisect.bisect_left(crlfs, found)
                end = cursor + bisect.bisect_left(crlfs, cursor)
                match_eol = re.search(r"\r\n|\r|\n", text[begin:end])
                eol = match_eol or default_eol
                replacement = utf8(new.replace("\n", eol.group() if eol else "\n"))
                prefix = utf8(text[raw_cursor:begin])
                size += len(prefix) + len(replacement)
                if size > MAX_FILE:
                    raise Fault("FS_TOO_LARGE", "The edited file would exceed the remote UTF-8 text limit.", path)
                out.write(prefix)
                out.write(replacement)
                raw_cursor = end
            out.write(utf8(text[raw_cursor:]))
            if out.tell() > MAX_FILE:
                raise Fault("FS_TOO_LARGE", "The edited file would exceed the remote UTF-8 text limit.", path)
            result = publish(ws, fd, leaf, path, out.getvalue(), version(info))
    except OSError as error:
        raise os_fault(error, path) from None
    return {"path": path, "version": result, "replacements": count}


class Budget:
    def __init__(self):
        self.entries = 0
        self.bytes = RESULT_BYTES
        self.truncated = False

    def put(self, results, value):
        size = len(json.dumps(value, ensure_ascii=False).encode("utf-8"))
        if len(results) >= MAX_RESULTS or size > self.bytes:
            self.truncated = True
            return False
        self.bytes -= size
        results.append(value)
        return True

    def names(self, fd, path):
        names = []
        with os.scandir(fd) as items:
            for item in items:
                if self.entries >= MAX_ENTRIES:
                    self.truncated = True
                    break
                self.entries += 1
                # JSON paths must round-trip as UTF-8, even on Unix filesystems with raw-byte names.
                try:
                    name = item.name
                    length = len((path.rstrip("/") + "/" + name).encode("utf-8"))
                except UnicodeError:
                    self.truncated = True
                    continue
                if length > MAX_PATH:
                    self.truncated = True
                    continue
                names.append(name)
        return sorted(names)


MAX_SKILL_ROOTS = 8
MAX_SKILL_FILES = 48
MAX_SKILL_HEAD = 8 * 1024


def browse(ws, args):
    value = args.get("path", "")
    string(value, "path", empty=True, byte_limit=MAX_PATH)
    path = ws.absolute(value if value.strip() else ws.root or "~")
    budget, directories = Budget(), []
    with ws.directory(path) as fd:
        for name in budget.names(fd, path):
            full = os.path.join(path, name)
            try:
                if stat.S_ISDIR(os.stat(name, dir_fd=fd, follow_symlinks=False).st_mode):
                    if not budget.put(directories, {"name": name, "path": full}):
                        break
            except FileNotFoundError:
                budget.truncated = True
    return {"path": path, "directories": directories, "truncated": budget.truncated}


def skill_roots(ws, value):
    if not isinstance(value, list) or not 1 <= len(value) <= MAX_SKILL_ROOTS:
        raise invalid(f"roots must list 1 to {MAX_SKILL_ROOTS} skill roots.")
    roots = []
    for entry in value:
        if not isinstance(entry, dict):
            raise invalid("Each skill root must be an object.")
        roots.append((ws.absolute(path_arg(entry.get("path"), "path")),
                      string(entry.get("source"), "source", byte_limit=64),
                      integer(entry.get("rank"), "rank", 0, 1_000_000)))
    return roots


def skill_head(ws, path):
    """Read the frontmatter-sized head of one skill file, never following symlinks."""
    try:
        with ws.parent(path) as (fd, leaf):
            info = regular_stat(fd, leaf, path)
            if info.st_size > MAX_FILE:
                raise Fault("FS_TOO_LARGE", "The skill file exceeds the remote UTF-8 text limit.", path)
            handle = os.open(leaf, FILE_FLAGS, dir_fd=fd)
            with os.fdopen(handle, "rb") as stream:
                data = stream.read(MAX_SKILL_HEAD)
    except OSError as error:
        raise os_fault(error, path) from None
    try:
        return data.decode("utf-8")
    except UnicodeError:
        raise Fault("FS_NOT_UTF8", "The skill file is not UTF-8 text.", path) from None


def skill_scan(ws, args):
    """List top-level skills in each root: `<name>/SKILL.md` bundles and `<name>.md` files."""
    roots = skill_roots(ws, args.get("roots"))
    skills, complete = [], True
    for path, source, rank in roots:
        if len(skills) >= MAX_SKILL_FILES:
            complete = False
            break
        budget = Budget()
        try:
            with ws.directory(path) as fd:
                names = budget.names(fd, path)
                if budget.truncated:
                    complete = False
                for name in names:
                    if len(skills) >= MAX_SKILL_FILES:
                        complete = False
                        break
                    if name.startswith("."):
                        continue
                    try:
                        info = os.stat(name, dir_fd=fd, follow_symlinks=False)
                    except OSError:
                        complete = False
                        continue
                    try:
                        if stat.S_ISDIR(info.st_mode):
                            target = os.path.join(path, name, "SKILL.md")
                            head = skill_head(ws, target)
                        elif stat.S_ISREG(info.st_mode) and name.endswith(".md"):
                            target = os.path.join(path, name)
                            head = skill_head(ws, target)
                        else:
                            continue
                    except Fault as error:
                        code = error.error["code"]
                        if code in ("FS_ENOENT", "FS_ENOTDIR", "FS_SYMLINK"):
                            continue
                        if code in ("FS_NOT_UTF8", "FS_TOO_LARGE"):
                            complete = False
                            continue
                        raise
                    skills.append({"path": target, "source": source, "rank": rank, "head": head})
        except Fault as error:
            # A missing root is ordinary absence, not a failed observation.
            if error.error["code"] in ("FS_ENOENT", "FS_ENOTDIR"):
                continue
            raise
    return {"skills": skills, "complete": complete}


def tree(fd, path, budget, parts=()):
    """No-follow DFS. Yield descriptors only within the iterator's stack lifetime."""
    for name in budget.names(fd, path):
        if name == ".git" or name.startswith(".dsh-remote-"):
            continue
        full = os.path.join(path, name)
        child_parts = (*parts, name)
        try:
            info = os.stat(name, dir_fd=fd, follow_symlinks=False)
        except OSError:
            budget.truncated = True
            continue
        if stat.S_ISREG(info.st_mode):
            yield full, child_parts, fd, name, info
        elif stat.S_ISDIR(info.st_mode):
            if len(child_parts) >= MAX_DEPTH:
                budget.truncated = True
                continue
            try:
                child = os.open(name, DIR_FLAGS, dir_fd=fd)
            except OSError:
                budget.truncated = True
                continue
            try:
                yield from tree(child, full, budget, child_parts)
            finally:
                os.close(child)


def matcher(pattern):
    parts = tuple(part for part in pattern.split("/") if part not in ("", "."))
    if pattern.startswith("/") or not parts or ".." in parts or len(parts) > MAX_DEPTH:
        raise invalid("Search globs must be relative to the search path and cannot contain '..'.")
    if len(parts) == 1 and parts[0] != "**":
        return lambda names: fnmatch.fnmatchcase(names[-1], parts[0])

    def match(names):
        states = {0}
        for name in names:
            next_states = set()
            for index in states:
                while index < len(parts) and parts[index] == "**":
                    next_states.add(index)
                    index += 1
                if index < len(parts) and fnmatch.fnmatchcase(name, parts[index]):
                    next_states.add(index + 1)
            if not next_states:
                return False
            states = next_states
        return any(all(part == "**" for part in parts[index:]) for index in states)

    return match


@contextlib.contextmanager
def search_targets(ws, path, budget):
    info = ws.info(path)
    if stat.S_ISDIR(info.st_mode):
        with ws.directory(path) as fd, contextlib.closing(tree(fd, path, budget)) as items:
            yield items
    elif stat.S_ISREG(info.st_mode):
        with ws.parent(path) as (fd, leaf):
            yield iter([(path, (leaf,), fd, leaf, info)])
    else:
        raise not_file(path)


def glob_paths(ws, args):
    pattern = string(args.get("pattern"), "pattern", byte_limit=1024)
    match = matcher(pattern)
    path = ws.absolute(args.get("path", "."))
    budget, paths = Budget(), []
    with search_targets(ws, path, budget) as items:
        for full, parts, _, _, _ in items:
            if match(parts) and not budget.put(paths, full):
                break
    return {"paths": paths, "truncated": budget.truncated, "engine": "python"}


def rg_command(executable, pattern):
    # Feed already-opened content over stdin. Never pass workspace names to a second
    # path resolver, allow rg config/preprocessors, or follow repository symlinks.
    return [executable, "--no-config", "--color", "never", "--no-filename", "--line-number",
            "--max-count", str(MAX_RESULTS + 1), "-e", pattern, "--", "-"]


def rg_search(command, data):
    try:
        result = subprocess.run(command, input=data, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                timeout=2, check=False)
    except subprocess.TimeoutExpired:
        raise Fault("REMOTE_TIMEOUT", "The remote ripgrep search timed out.") from None
    if result.returncode not in (0, 1):
        detail = result.stderr[:300].decode("utf-8", "replace").strip()
        raise Fault("FS_INVALID_PATTERN", "ripgrep could not run the search." + (" " + detail if detail else ""))
    return result.stdout


def grep_paths(ws, args):
    pattern = string(args.get("pattern"), "pattern", byte_limit=1024)
    if "\n" in pattern or "\r" in pattern:
        raise invalid("grep pattern must fit on one line.")
    include = args.get("include")
    match = matcher(string(include, "include", byte_limit=1024)) if include is not None else lambda _: True
    path = ws.absolute(args.get("path", "."))
    executable = shutil.which("rg")
    command = None
    if executable:
        command = rg_command(os.path.abspath(executable), pattern)
        rg_search(command, b"")  # Validate the pattern even when there are no files to read.
    else:
        try:
            regex = re.compile(pattern)
        except re.error as error:
            raise Fault("FS_INVALID_PATTERN", str(error)) from None

    budget, matches, remaining = Budget(), [], MAX_GREP_BYTES
    expires = time.monotonic() + 10

    def debit(count):
        nonlocal remaining
        remaining -= count

    with search_targets(ws, path, budget) as items:
        for full, parts, fd, leaf, info in items:
            if time.monotonic() >= expires or remaining <= 0:
                budget.truncated = True
                break
            if not match(parts):
                continue
            if info.st_size > MAX_FILE:
                budget.truncated = True
                continue
            if info.st_size > remaining:
                budget.truncated = True
                break
            try:
                text, _ = read_text(fd, leaf, full, on_bytes=debit)
            except Fault as error:
                if error.error["code"] != "FS_NOT_UTF8":
                    budget.truncated = True
                continue
            if remaining < 0:
                budget.truncated = True
                break
            text = lf(text)
            if command:
                if not text:
                    continue
                rows = (row.partition(b":") for row in rg_search(command, utf8(text)).split(b"\n") if row)
                found = ((int(number), line.decode("utf-8")) for number, separator, line in rows if separator)
            else:
                found = ((number, line) for number, row in enumerate(io.StringIO(text), 1)
                         if regex.search(line := row[:-1] if row.endswith("\n") else row))
            for number, line in found:
                snippet = utf8(line)
                if not budget.put(matches, {"path": full, "line": number,
                                            "text": snippet[:2048].decode("utf-8", "ignore"),
                                            **({"lineTruncated": True} if len(snippet) > 2048 else {})}):
                    return {"matches": matches, "truncated": True, "engine": "rg" if command else "python"}
                if len(snippet) > 2048:
                    budget.truncated = True
    return {"matches": matches, "truncated": budget.truncated, "engine": "rg" if command else "python"}


def parse_patch(patch):
    lines = lf(patch).split("\n", MAX_PATCH_LINES + 1)
    if lines[-1] == "":
        lines.pop()
    if len(lines) > MAX_PATCH_LINES:
        raise Fault("FS_TOO_LARGE", "The patch has too many lines.")
    if len(lines) < 3 or lines[0] != "*** Begin Patch" or lines[-1] != "*** End Patch":
        raise Fault("FS_INVALID_PATCH", "Expected a nonempty *** Begin Patch / *** End Patch block.")
    actions = {"*** Add File": "add", "*** Delete File": "delete", "*** Update File": "update"}
    files = []
    i, end = 1, len(lines) - 1

    def bad(index, message):
        return Fault("FS_INVALID_PATCH", f"Patch line {index + 1}: {message}")

    while i < end:
        if len(files) == MAX_PATCH_FILES:
            raise Fault("FS_TOO_LARGE", "The patch targets too many files.")
        tag, _, name = lines[i].partition(": ")
        action = actions.get(tag)
        if not action or not name:
            raise bad(i, "expected an Add File, Delete File, or Update File header with a path.")
        i += 1
        destination, hunks, added = None, [], []
        if action == "add":
            while i < end and lines[i].startswith("+"):
                added.append(lines[i][1:] + "\n")
                i += 1
        elif action == "update":
            if i < end and lines[i].startswith("*** Move to: "):
                destination = lines[i][len("*** Move to: "):]
                if not destination:
                    raise bad(i, "a move destination path is required.")
                i += 1
            while i < end and not lines[i].startswith("*** "):
                anchor = None
                if lines[i] == "@@" or lines[i].startswith("@@ "):
                    anchor = lines[i][3:] or None
                    i += 1
                elif hunks:
                    raise bad(i, "expected an @@ hunk separator.")
                body = []
                while i < end and (lines[i] == "" or lines[i][:1] in (" ", "+", "-")):
                    body.append((lines[i][:1] or " ", lines[i][1:]))
                    i += 1
                if not body or all(marker == " " for marker, _ in body):
                    raise bad(i, "each update hunk must contain additions or removals.")
                eof = i < end and lines[i] == "*** End of File"
                if eof:
                    i += 1
                hunks.append((anchor, body, eof))
            if not hunks and destination is None:
                raise bad(i, "an Update File requires a hunk or a move destination.")
        files.append((action, name, destination, hunks, added))
    return files


def find_chunk(lines, chunk, start, eof):
    if eof:
        index = len(lines) - len(chunk)
        return index if index >= start and lines[index:] == chunk else -1
    if not chunk:
        return start
    # Linear matching also bounds work for files with repeated context lines.
    overlaps = [0] * len(chunk)
    matched = 0
    for i in range(1, len(chunk)):
        while matched and chunk[i] != chunk[matched]:
            matched = overlaps[matched - 1]
        if chunk[i] == chunk[matched]:
            matched += 1
        overlaps[i] = matched
    matched = 0
    for i in range(start, len(lines)):
        while matched and lines[i] != chunk[matched]:
            matched = overlaps[matched - 1]
        if lines[i] == chunk[matched]:
            matched += 1
            if matched == len(chunk):
                return i - matched + 1
    return -1


def apply_hunks(text, hunks, path):
    lines, endings = [], []
    for row in io.StringIO(text, newline=""):
        end = "\r\n" if row.endswith("\r\n") else row[-1] if row.endswith(("\r", "\n")) else ""
        lines.append(row[:-len(end)] if end else row)
        endings.append(end)
    default_end = next((ending for ending in endings if ending), "\n")
    finished = not endings or bool(endings[-1])
    cursor, updated, updated_ends = 0, [], []
    for anchor, body, eof in hunks:
        seek = cursor
        if anchor is not None:
            seek = find_chunk(lines, [anchor], seek, False) + 1
            if not seek:
                raise Fault("FS_PATCH_MISMATCH", "A patch context anchor was not found.", path)
        old = [line for marker, line in body if marker != "+"]
        start = find_chunk(lines, old, seek, eof)
        if start < 0:
            raise Fault("FS_PATCH_MISMATCH", "A patch hunk did not match the current file.", path)
        ending = next((endings[j] for j in range(start, start + len(old)) if endings[j]), default_end)
        updated.extend(lines[cursor:start])
        updated_ends.extend(endings[cursor:start])
        cursor = start
        for marker, line in body:
            if marker == "+":
                updated.append(line)
                updated_ends.append(ending)
            else:
                if marker == " ":
                    updated.append(lines[cursor])
                    updated_ends.append(endings[cursor])
                cursor += 1
    updated.extend(lines[cursor:])
    updated_ends.extend(endings[cursor:])
    out = io.BytesIO()
    for i, (line, ending) in enumerate(zip(updated, updated_ends)):
        terminal = i + 1 == len(updated)
        out.write(utf8(line + ((ending or default_end) if not terminal or finished else "")))
        if out.tell() > MAX_FILE:
            raise Fault("FS_TOO_LARGE", "The patched file would exceed the remote UTF-8 text limit.", path)
    return out.getvalue()


def patch_files(ws, args):
    files = parse_patch(string(args.get("patch"), "patch"))
    plan, seen = [], set()
    total = 0

    def preflight(value, create):
        path = ws.absolute(value)
        if path in seen:
            raise Fault("FS_INVALID_PATCH", "Each path may appear only once in a patch.", path)
        seen.add(path)
        with ws.parent(path) as (fd, leaf):
            info = regular_stat(fd, leaf, path, absent=create)
            if create and info is not None:
                raise Fault("FS_EEXIST", "The patch would create a file that already exists.", path, errno="EEXIST")
            return path, os.fstat(fd), info

    # Parse, resolve, verify, and prepare every file before any mutation. No mkdirs as a side effect.
    for action, value, destination, hunks, added in files:
        path, parent, before = preflight(value, action == "add")
        expected = version(before)
        data, mode, move = None, None, None
        if action == "add":
            data = utf8("".join(added))
        elif action == "update":
            with ws.parent(path) as (fd, leaf):
                if not same_inode(os.fstat(fd), parent):
                    raise stale(path)
                text, info = read_text(fd, leaf, path)
                check_version(info, expected, path)
            data = apply_hunks(text, hunks, path) if hunks else utf8(text)
            mode = before.st_mode
        if destination is not None:
            move = preflight(destination, True)[:2]
        if data is not None:
            total += len(data)
            if len(data) > MAX_FILE or total > MAX_PATCH_BYTES:
                raise Fault("FS_TOO_LARGE", "The patch would generate too much file data.", path)
        plan.append((action, path, parent, expected, data, mode, move))

    changes = []
    for action, path, parent, expected, data, mode, move in plan:
        current = path
        try:
            with ws.parent(path) as (fd, leaf):
                if not same_inode(os.fstat(fd), parent):
                    raise stale(path)
                if move is not None:
                    check_version(regular_stat(fd, leaf, path, absent=True), expected, path)
                    current, target_parent = move
                    with ws.parent(current) as (target_fd, target_leaf):
                        if not same_inode(os.fstat(target_fd), target_parent):
                            raise stale(current)
                        token = publish(ws, target_fd, target_leaf, current, data, None, mode)
                    # Moves are two per-file effects; retain and report a destination if removal fails.
                    changes.append({"path": current, "action": "add", "version": token})
                    current = path
                    remove(ws, fd, leaf, path, expected)
                    changes[-1] = {"path": move[0], "action": "move", "from": path, "version": token}
                elif action == "delete":
                    remove(ws, fd, leaf, path, expected)
                    changes.append({"path": path, "action": action})
                else:
                    token = publish(ws, fd, leaf, path, data, expected, mode)
                    changes.append({"path": path, "action": action, "version": token})
        except (Fault, OSError) as error:
            fault = error if isinstance(error, Fault) else os_fault(error, current)
            fault.error["details"] = {"applied": changes, "failedPath": current}
            if changes:
                fault.error["message"] += f" Patch stopped after publishing {len(changes)} change(s)."
            raise fault from None
    return {"changes": changes}


OPERATIONS = {"browse": browse, "stat": stat_path, "read": read_path, "write": write_path,
              "edit": edit_path, "apply_patch": patch_files, "glob": glob_paths, "grep": grep_paths,
              "skillscan": skill_scan, "preview": preview_path}


def run(request):
    if not isinstance(request, dict):
        raise invalid("Expected a JSON request object.")
    operation, args = request.get("operation"), request.get("args")
    if not isinstance(operation, str) or operation not in OPERATIONS or not isinstance(args, dict):
        raise invalid("Expected a supported operation and an arguments object.")
    root = request.get("root")
    if root is None and operation not in ("browse", "stat"):
        raise Fault("FS_WORKSPACE_REQUIRED", "A remote workspace root is required for this file operation.")
    ws = Workspace(root, request.get("cwd"))
    try:
        return OPERATIONS[operation](ws, args)
    finally:
        ws.close()


def deadline(*_):
    raise Fault("REMOTE_TIMEOUT", "The remote file helper exceeded its time limit.")


def main():
    # Bound work remotely as well; losing the local transport need not instantly kill a remote helper.
    signal.signal(signal.SIGALRM, deadline)
    signal.alarm(25)
    try:
        data = sys.stdin.buffer.read(MAX_INPUT + 1)
        if len(data) > MAX_INPUT:
            raise Fault("FS_TOO_LARGE", "The remote file request exceeds its size limit.")
        try:
            request = json.loads(data.decode("utf-8"))
        except (ValueError, RecursionError):
            raise invalid("Expected a valid UTF-8 JSON request.") from None
        response = {"ok": True, "result": run(request)}
    except Fault as error:
        response = {"ok": False, "error": error.error}
    except OSError as error:
        response = {"ok": False, "error": os_fault(error).error}
    finally:
        signal.alarm(0)
    result = json.dumps(response, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if len(result) > MAX_OUTPUT:
        result = b'{"ok":false,"error":{"code":"FS_TOO_LARGE","message":"The remote file response exceeded its size limit."}}'
    sys.stdout.buffer.write(result)


if __name__ == "__main__":
    main()
