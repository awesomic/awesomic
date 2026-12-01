/**
 * The in-VM side of every project Drive operation. One Python program, run as
 * the project app principal through the chat launcher, never as root. Every
 * path component is opened with O_NOFOLLOW relative to its parent's fd, so a
 * planted symlink anywhere in a path refuses the operation instead of
 * carrying it outside the root. Renames and removals act on the entry itself,
 * never on what a link points at. Scans never follow or list links.
 *
 * `seed DST RESERVE RULES...` copies the tree, minus what the ignore rules
 * (scanner argv) prune, into a fresh directory for an isolated Fusion child.
 * It sizes the copy first and refuses with `no_space`, before writing, when
 * the copy would leave less than RESERVE bytes free on the destination. It
 * may run on the root lane: it copies a link as a link and opens every entry
 * no-follow from its parent's fd, so a directory a chat
 * swaps for a link mid-copy refuses the copy instead of letting root read
 * another chat's private files through it. `read` of the ignore setting is
 * the other root-lane use (`project-vm-ignored-usage.ts`): the same no-follow
 * open, bounded to `MAX_RUNTIME_CONFIG_BYTES`.
 *
 * Result protocol: one JSON object on stdout. Exit 3 means a symlink refusal.
 * `export` also writes the file's raw bytes to fd 3, which the caller opened.
 */
import { WRITE_TEMP_NAME_PATTERN } from "@/project-files/drive-stored-file-fetch.ts";

/**
 * The `seed` answer for a copy that does not fit, refused before writing (it
 * carries `needed` and `free`), or for a disk that filled mid-copy (no sizes).
 */
export const PROJECT_DRIVE_SEED_NO_SPACE = "no_space";
/**
 * The conditional replace's answer where the kernel or file system lacks the
 * atomic swap: it refuses rather than check-then-rename, which another chat's
 * write could slip between and be overwritten.
 */
export const PROJECT_DRIVE_NO_ATOMIC_REPLACE = "no_atomic_replace";
/**
 * The conditional replace's answer when the root writer probe did not answer:
 * it cannot tell whether deleting the replaced page would lose a write.
 */
export const PROJECT_DRIVE_WRITER_PROBE_UNAVAILABLE = "writer_probe_unavailable";
/** The error word of an OSError the program does not name otherwise. */
export const PROJECT_DRIVE_OS_ERROR = "os";
/**
 * The only errors the conditional replace answers before its swap, so its
 * staged temp still holds just the caller's own bytes and may be deleted.
 * After the swap the program never answers an error (every step there ends
 * in a result), and any error word outside this list keeps the temp.
 */
export const PROJECT_DRIVE_REPLACE_PRE_SWAP_REFUSALS = [
  PROJECT_DRIVE_NO_ATOMIC_REPLACE,
  PROJECT_DRIVE_WRITER_PROBE_UNAVAILABLE,
  PROJECT_DRIVE_OS_ERROR,
] as const;
/** The exit code of every op error the script names in its JSON answer. */
export const PROJECT_DRIVE_OPS_ERROR_EXIT = 2;

export const PROJECT_DRIVE_OPS_SCRIPT = String.raw`
import array, base64, errno, fnmatch, hashlib, json, os, re, socket, stat, sys
ROOT, OP, ARGS = sys.argv[1], sys.argv[2], sys.argv[3:]
NF = os.O_NOFOLLOW
DIR = os.O_RDONLY | os.O_DIRECTORY | NF

def done(value, code=0):
    sys.stdout.write(json.dumps(value))
    sys.exit(code)

class LinkRefused(Exception):
    pass

# Raised, not exited: a batch read skips one linked path; the dispatcher exits 3 for every other op.
def link_refusal():
    raise LinkRefused()

def open_dir(name, fd):
    try:
        return os.open(name, DIR, dir_fd=fd)
    except OSError as e:
        if e.errno in (errno.ELOOP, errno.ENOTDIR):
            link_refusal()
        raise

def walk_parent(rel, create=False):
    parts = rel.split("/")
    fd = os.open(ROOT, DIR)
    for seg in parts[:-1]:
        try:
            nfd = open_dir(seg, fd)
        except FileNotFoundError:
            if not create:
                os.close(fd)
                raise
            try:
                os.mkdir(seg, 0o2775, dir_fd=fd)
            except FileExistsError:
                pass
            nfd = open_dir(seg, fd)
        os.close(fd)
        fd = nfd
    return fd, parts[-1]

# mtime and ctime, reported apart: a copy that keeps an old mtime (cp -p,
# tar x, unzip -o) moves mtime backwards, and ctime only where the Drive's
# file system updates it. Folding them into max() hid the first whenever the
# second stood still.
def times_ms(st):
    return [int(st.st_mtime * 1000), int(st.st_ctime * 1000)]

def lstat_at(name, fd):
    try:
        return os.stat(name, dir_fd=fd, follow_symlinks=False)
    except FileNotFoundError:
        return None

def copy(src, dst, sync=True):
    while True:
        chunk = os.read(src, 1 << 20)
        if not chunk:
            break
        view = memoryview(chunk)
        while view:
            view = view[os.write(dst, view):]
    if sync:
        os.fsync(dst)

def op_write(rel, exclusive, mode):
    fd, name = walk_parent(rel, create=True)
    # The bytes arrive on stdin: root opened the private stage before the uid drop.
    src = 0
    mode = int(mode, 8)
    st = lstat_at(name, fd)
    if exclusive == "1" and st is not None:
        done({"result": "exists"})
    if st is not None and stat.S_ISDIR(st.st_mode):
        done({"error": "is_directory"}, ${PROJECT_DRIVE_OPS_ERROR_EXIT})
    # Both kinds land through a temp file: a copy cut short (a timeout, a dead
    # worker) never leaves a truncated file at the final name for the mirror.
    tmp = "${WRITE_TEMP_NAME_PATTERN.replace("*", "%s")}" % os.urandom(8).hex()
    dst = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | NF, mode, dir_fd=fd)
    try:
        # The exact mode, not one the umask cut: the project group must keep write.
        os.fchmod(dst, mode)
        copy(src, dst)
        os.close(dst)
        if exclusive == "1":
            # Never replaces: a file another writer created meanwhile stays.
            if not rename_noreplace(tmp, fd, name, fd):
                os.unlink(tmp, dir_fd=fd)
                done({"result": "exists"})
        else:
            os.rename(tmp, name, src_dir_fd=fd, dst_dir_fd=fd)
    except BaseException:
        try:
            os.unlink(tmp, dir_fd=fd)
        except OSError:
            pass
        raise
    done({"result": "written"})

def open_file(rel, max_bytes):
    """(fd, stat) of a regular file within max_bytes, None when absent, or an error word (too_large, not_file)."""
    try:
        fd, name = walk_parent(rel)
    except FileNotFoundError:
        return None
    try:
        f = os.open(name, os.O_RDONLY | os.O_NONBLOCK | NF, dir_fd=fd)
    except FileNotFoundError:
        return None
    except OSError as e:
        if e.errno == errno.ELOOP:
            link_refusal()
        raise
    finally:
        os.close(fd)
    try:
        st = os.fstat(f)
        if not stat.S_ISREG(st.st_mode):
            error = "not_file"
        elif st.st_size > int(max_bytes):
            error = "too_large"
        else:
            return f, st
    except BaseException:
        os.close(f)
        raise
    os.close(f)
    return error

def read_one(rel, max_bytes, inline_max=None):
    """The file's bytes, None when absent, or an error word (too_large, not_file, large)."""
    opened = open_file(rel, max_bytes)
    if not isinstance(opened, tuple):
        return opened
    f, st = opened
    try:
        # Too big to carry as base64 inside the JSON result: the caller exports it instead.
        if inline_max is not None and st.st_size > int(inline_max):
            return "large"
        chunks = []
        while True:
            chunk = os.read(f, 1 << 20)
            if not chunk:
                break
            chunks.append(chunk)
        return b"".join(chunks)
    finally:
        os.close(f)

def op_read(rel, max_bytes, inline_max=None):
    data = read_one(rel, max_bytes, inline_max)
    if data is None:
        done({"result": "absent"})
    if data == "large":
        done({"result": "large"})
    if isinstance(data, str):
        done({"error": data}, ${PROJECT_DRIVE_OPS_ERROR_EXIT})
    done({"result": "data", "base64": base64.b64encode(data).decode()})

# Many files in one command (the mirror's batches). The [[path, maxBytes], ...]
# spec arrives on stdin (root opened the private stage). A path that is absent, a link, not a regular file,
# over its maxBytes or over inline_max reads as null; the next refresh decides it from a new scan.
def op_readmany(inline_max):
    spec = json.loads(sys.stdin.buffer.read())
    out = {}
    for rel, max_bytes in spec:
        try:
            data = read_one(rel, max_bytes, inline_max)
        except (LinkRefused, OSError):
            data = None
        out[rel] = base64.b64encode(data).decode() if isinstance(data, bytes) else None
    done({"result": "files", "files": out})

# One large file, raw, to fd 3: root opened an empty private stage there before the
# uid drop, and the worker downloads the stage. The JSON result carries the size and
# sha256 of exactly the bytes written, so a short or altered download is refused.
def op_export(rel, max_bytes):
    opened = open_file(rel, max_bytes)
    if opened is None:
        done({"result": "absent"})
    if isinstance(opened, str):
        done({"error": opened}, ${PROJECT_DRIVE_OPS_ERROR_EXIT})
    f, _ = opened
    h, size, limit = hashlib.sha256(), 0, int(max_bytes)
    try:
        while True:
            # One byte past the bound shows a file that grew past it while being copied.
            chunk = os.read(f, min(1 << 20, limit + 1 - size))
            if not chunk:
                break
            size += len(chunk)
            if size > limit:
                done({"error": "too_large"}, ${PROJECT_DRIVE_OPS_ERROR_EXIT})
            h.update(chunk)
            view = memoryview(chunk)
            while view:
                view = view[os.write(3, view):]
    finally:
        os.close(f)
    done({"result": "data", "size": size, "sha256": h.hexdigest()})

def op_rename(src_rel, dst_rel, no_replace, if_sha256=""):
    try:
        sfd, sname = walk_parent(src_rel)
    except FileNotFoundError:
        done({"result": "absent"})
    if lstat_at(sname, sfd) is None:
        done({"result": "absent"})
    if if_sha256:
        # A conditional replace needs the page to be there: never create its folders.
        try:
            dfd, dname = walk_parent(dst_rel)
        except FileNotFoundError:
            done({"result": "absent_target"})
        done({"result": replace_if_unchanged(sname, sfd, dname, dfd, if_sha256)})
    dfd, dname = walk_parent(dst_rel, create=True)
    if no_replace == "1":
        done({"result": "renamed" if rename_noreplace(sname, sfd, dname, dfd) else "exists"})
    os.rename(sname, dname, src_dir_fd=sfd, dst_dir_fd=dfd)
    done({"result": "renamed"})

# What identifies one version of a file: the inode and its last content change.
# Not ctime, which the swap below changes by itself.
def version_of(st):
    return (st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns)

def digest_fd(f):
    h = hashlib.sha256()
    while True:
        chunk = os.read(f, 1 << 20)
        if not chunk:
            return h.hexdigest()
        h.update(chunk)

# The version and sha256 of the regular file at name; None when nothing is
# there. Raises for anything else (a link, a folder, a file this user cannot
# read); after a swap, version_at answers "unknown" instead, so a comparison
# with it is never equal and nothing it names is deleted or left in place.
def read_version(name, fd):
    try:
        f = os.open(name, os.O_RDONLY | os.O_NONBLOCK | NF, dir_fd=fd)
    except FileNotFoundError:
        return None
    try:
        st = os.fstat(f)
        if not stat.S_ISREG(st.st_mode):
            raise OSError(errno.EINVAL, "not a regular file")
        return version_of(st), digest_fd(f)
    finally:
        os.close(f)

def version_at(name, fd):
    try:
        return read_version(name, fd)
    except OSError:
        return "unknown"

# Replace the regular file at dname with sname only while it holds exactly the
# bytes with this sha256 (a conditional save). Another chat writes the
# Drive without any lock this op could take, so the check alone is not enough:
# the swap is atomic (renameat2 RENAME_EXCHANGE), and what it displaced is
# compared with the version and bytes checked. A write landing in between is
# swapped back into place and the save refused, never overwritten; one that
# lands on our file in the microseconds between the two swaps stays at the temp
# name ("changed_temp_kept") for the caller to keep, as does any file at the
# temp this op cannot delete under the lease below. A writer that opened the
# page before the swap still writes the displaced file through its descriptor,
# so the displaced file is deleted only under a kernel read lease, which the
# kernel grants only while no open file anywhere has it open for writing (see
# hold_writer_lease): a descriptor a forked child inherited, one passed over a
# socket or a shared writable mapping all count. A write-open that starts while
# the lease is held waits on it and breaks it, so the lease is checked again
# right before the delete and a broken one keeps the file. Only a write-open
# starting in the moment between that check and the delete still reaches the
# deleted copy, and only through the temp's random name or a /proc reopen of a
# descriptor someone already holds: the page's path no longer leads to it.
# Every "it is unchanged" below compares the bytes too, not only
# the inode, size and mtime, which a same-size write within one timestamp tick
# leaves equal. Where the kernel or file system lacks the swap there is no safe
# way to replace, so the save fails without touching the page.
def replace_if_unchanged(sname, sfd, dname, dfd, expected):
    try:
        f = os.open(dname, os.O_RDONLY | os.O_NONBLOCK | NF, dir_fd=dfd)
    except FileNotFoundError:
        return "absent_target"
    except OSError as e:
        if e.errno == errno.ELOOP:
            link_refusal()
        raise
    try:
        st = os.fstat(f)
        if not stat.S_ISREG(st.st_mode):
            return "changed"
        if digest_fd(f) != expected:
            return "changed"
    finally:
        os.close(f)
    checked = (version_of(st), expected)
    staged = read_version(sname, sfd)
    # The writer probe must answer before anything moves.
    if hold_writer_lease(sname, sfd) is None:
        done({"error": "${PROJECT_DRIVE_WRITER_PROBE_UNAVAILABLE}"}, ${PROJECT_DRIVE_OPS_ERROR_EXIT})
    release_writer_lease()
    try:
        swapped = rename_exchange(sname, sfd, dname, dfd)
    except FileNotFoundError:
        # Another chat deleted the page after the check: the swap failed as a
        # whole, so nothing moved and the temp is still our staged file.
        if lstat_at(dname, dfd) is None:
            return "absent_target"
        raise
    if not swapped:
        done({"error": "${PROJECT_DRIVE_NO_ATOMIC_REPLACE}"}, ${PROJECT_DRIVE_OPS_ERROR_EXIT})
    # From here the temp name may hold someone else's page. Reads of it go
    # through version_at, which never raises, so an entry this user cannot
    # read is swapped back like any other change; a step that still fails
    # leaves the temp for the caller to keep.
    try:
        # Lease first, then compare: a writer that closed before the lease
        # wrote before it, which the comparison sees; one that opens it for
        # writing meanwhile breaks the lease, which the last check sees. No
        # answer keeps the page.
        writing = hold_writer_lease(sname, sfd)
        try:
            if writing is False and version_at(sname, sfd) == checked and writer_lease_intact():
                try:
                    os.unlink(sname, dir_fd=sfd)
                    dropped = True
                except OSError:
                    dropped = False  # The temp is the version checked, which Files holds.
                # "Saved" only while the page still holds this save's bytes: a
                # writer that replaced or wrote the page since the swap (an
                # unconditional one, such as an older worker) holds the page
                # now, so the save reports the change instead of a 200. A temp
                # not dropped here under the lease is kept, never left to the
                # caller's unleased delete.
                if version_at(dname, dfd) == staged:
                    return "renamed"
                return "changed" if dropped else "changed_temp_kept"
        finally:
            release_writer_lease()
        # A third writer that replaced our file at the page since the swap
        # holds the newest copy: it stays, and the version displaced is kept
        # beside it. Only our own file, by inode, is swapped back.
        now = version_at(dname, dfd)
        if staged is not None and (not isinstance(now, tuple) or now[0][:2] != staged[0][:2]):
            return "changed_temp_kept"
        rename_exchange(sname, sfd, dname, dfd)
        # The swap back moved whatever sat at dname to the temp name. When that
        # is our staged file, untouched and open nowhere for writing, it is ours
        # to drop, here under the lease like the displaced page above, not by
        # the caller after it; when another write landed on it meanwhile, or a
        # writer that opened the page by path still holds it (or the probe
        # cannot say), it is someone's work: the caller must not delete it.
        # Leased before the comparison, so a write that ends meanwhile is
        # compared too.
        if lstat_at(sname, sfd) is None:
            return "changed"
        writing = hold_writer_lease(sname, sfd)
        try:
            if writing is False and staged is not None and version_at(sname, sfd) == staged and writer_lease_intact():
                try:
                    os.unlink(sname, dir_fd=sfd)
                except OSError:
                    # Still there: the caller would delete it without the
                    # lease, so it keeps it instead.
                    return "changed_temp_kept"
                return "changed"
        finally:
            release_writer_lease()
        return "changed_temp_kept"
    except Exception:
        return "changed_temp_kept"

# Whether any open file in the VM has this file open for writing. Every chat
# runs as its own uid, whose files this app principal may not lease, so it
# hands a read-only descriptor of the file to the root writer probe
# (PROJECT_DRIVE_WRITER_PROBE_SCRIPT) the launcher started beside it, over the
# socket on fd 4. Root asks the kernel for a read lease on it: granted ("0",
# False) only while nothing has the file open for writing, and then held until
# release_writer_lease; refused ("1", True) otherwise. None when the probe
# does not answer, or the file is not a regular one: there is no safe answer
# then. Nothing there is False.
PROBE = []

def hold_writer_lease(name, fd):
    try:
        f = os.open(name, os.O_RDONLY | os.O_NONBLOCK | NF, dir_fd=fd)
    except FileNotFoundError:
        return False
    except OSError:
        return None
    try:
        # Only a regular file can be written through a descriptor; anything
        # else (a folder another chat put there) is no answer, which keeps it.
        if not stat.S_ISREG(os.fstat(f).st_mode):
            return None
        if not PROBE:
            PROBE.append(socket.socket(fileno=4))
        PROBE[0].sendmsg([b"lease\n"], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", [f]))])
        answer = PROBE[0].recv(8)
    except OSError:
        answer = b""
    finally:
        os.close(f)
    if answer == b"0\n":
        HELD.append(True)
        return False
    if answer == b"1\n":
        return True
    return None

HELD = []

# Whether the held lease is still unbroken: a write-open of the file since it
# was taken (one waiting on it, or one the kernel let through once the
# lease-break time ran out) breaks it. False without an answer.
def writer_lease_intact():
    if not HELD:
        return False
    try:
        PROBE[0].send(b"check\n")
        return PROBE[0].recv(8) == b"0\n"
    except OSError:
        return False

# Ends the lease hold_writer_lease took, if any; root answers nothing.
def release_writer_lease():
    if not HELD:
        return
    HELD.clear()
    try:
        PROBE[0].send(b"release\n")
    except OSError:
        pass

RENAME_EXCHANGE = 2

def rename_exchange(sname, sfd, dname, dfd):
    """Swap two entries atomically; False where renameat2(RENAME_EXCHANGE) is unavailable."""
    try:
        import ctypes
        libc = ctypes.CDLL(None, use_errno=True)
        renameat2 = libc.renameat2
    except (OSError, AttributeError):
        return False
    if renameat2(sfd, os.fsencode(sname), dfd, os.fsencode(dname), RENAME_EXCHANGE) == 0:
        return True
    err = ctypes.get_errno()
    if err in (errno.EINVAL, errno.ENOSYS):
        return False
    raise OSError(err, os.strerror(err), dname)

RENAME_NOREPLACE = 1

# Studio's own temp files (the stream temp, STREAM_TEMP_NAME_PATTERN, and the
# write temp above): nobody else writes or replaces them.
OWNED_TEMP_PATTERNS = (".somic-stream-*.part", ".somic-write-*")

# Atomic on Linux: renameat2(RENAME_NOREPLACE) refuses a destination that appears
# at any moment, so a chat creating it between a check and the rename is never
# overwritten. Where the kernel, filesystem or libc lacks renameat2
# (EINVAL/ENOSYS, or no symbol), one of Studio's own temp files is published
# with link(), which refuses an existing name just as atomically on every POSIX
# file system, and its temp name removed; a file system without hard links
# fails the op rather than risk an overwrite. Any other source (a live file or
# folder a Files rename moves) keeps check-then-rename: removing its old name
# after a link could delete a newer save another chat placed there meanwhile.
def rename_noreplace(sname, sfd, dname, dfd):
    try:
        import ctypes
        libc = ctypes.CDLL(None, use_errno=True)
        renameat2 = libc.renameat2
    except (OSError, AttributeError):
        renameat2 = None
    if renameat2 is not None:
        if renameat2(sfd, os.fsencode(sname), dfd, os.fsencode(dname), RENAME_NOREPLACE) == 0:
            return True
        err = ctypes.get_errno()
        if err == errno.EEXIST:
            return False
        if err not in (errno.EINVAL, errno.ENOSYS):
            raise OSError(err, os.strerror(err), dname)
    source = lstat_at(sname, sfd)
    owned = any(fnmatch.fnmatchcase(sname, pattern) for pattern in OWNED_TEMP_PATTERNS)
    if owned and source is not None and stat.S_ISREG(source.st_mode):
        try:
            os.link(sname, dname, src_dir_fd=sfd, dst_dir_fd=dfd, follow_symlinks=False)
        except FileExistsError:
            return False
        os.unlink(sname, dir_fd=sfd)
        return True
    if lstat_at(dname, dfd) is not None:
        return False
    os.rename(sname, dname, src_dir_fd=sfd, dst_dir_fd=dfd)
    return True

def op_mkdir(rel):
    fd, name = walk_parent(rel, create=True)
    st = lstat_at(name, fd)
    if st is None:
        os.mkdir(name, 0o2775, dir_fd=fd)
    elif stat.S_ISLNK(st.st_mode):
        link_refusal()
    elif not stat.S_ISDIR(st.st_mode):
        done({"error": "not_directory"}, ${PROJECT_DRIVE_OPS_ERROR_EXIT})
    done({"result": "ok"})

def op_remove(rel):
    try:
        fd, name = walk_parent(rel)
    except FileNotFoundError:
        done({"result": "absent"})
    st = lstat_at(name, fd)
    if st is None:
        done({"result": "absent"})
    if stat.S_ISDIR(st.st_mode):
        try:
            os.rmdir(name, dir_fd=fd)
        except OSError as e:
            if e.errno in (errno.ENOTEMPTY, errno.EEXIST):
                done({"result": "not_empty"})
            raise
    else:
        os.unlink(name, dir_fd=fd)
    done({"result": "removed"})

def segment_matches(pattern, segment):
    return re.fullmatch(".*".join(re.escape(p) for p in pattern.split("*")), segment) is not None

def ignored(rel, rules, is_dir):
    segments = rel.split("/")
    # Match each path level independently, like git: the last rule matching a
    # folder controls that folder, and an excluded ancestor cannot be reopened
    # by a rule matching a descendant.
    for depth in range(1, len(segments) + 1):
        candidate = "/".join(segments[:depth])
        candidate_is_dir = depth < len(segments) or is_dir
        verdict = None
        for rule in rules:
            if rule.get("directoryOnly") and not candidate_is_dir:
                continue
            matched = (candidate == rule["pattern"] if rule["kind"] == "path" else segment_matches(rule["pattern"], segments[depth - 1]))
            if matched:
                verdict = not rule.get("negated", False)
        if verdict is True:
            return True
    return False

def op_scan():
    # The spec arrives on stdin from the private stage: thousands of touched
    # paths overflow argv, and the app principal cannot open the stage itself.
    spec = json.loads(sys.stdin.buffer.read())
    rules, out = spec["ignore"], []
    counts = {"entries": 0, "dirs": 0}
    state = {"complete": True, "capped": False}

    def full():
        if counts["entries"] >= spec["maxEntries"] or counts["dirs"] >= spec["maxDirectories"]:
            state["complete"] = False
            state["capped"] = True
            return True
        return False

    # A live project changes under the scan (a dev server's temp files, a
    # build, another chat's rm): an entry that vanished or cannot be read is
    # skipped and the scan reported incomplete, so the mirror trashes nothing.
    # One the app principal may not read is also named, so the note says why.
    unreadable = []

    def skipped(rel=None, error=None):
        state["complete"] = False
        if rel is not None and isinstance(error, PermissionError):
            unreadable.append(rel)

    def emit_file(rel, fd, name, st):
        sha = None
        if st.st_size <= spec["hashMaxBytes"]:
            try:
                # O_NONBLOCK: a FIFO swapped in after the listing must not hang the scan.
                f = os.open(name, os.O_RDONLY | os.O_NONBLOCK | NF, dir_fd=fd)
            except OSError as e:
                return skipped(rel, e)
            try:
                if not stat.S_ISREG(os.fstat(f).st_mode):
                    return skipped()
                h = hashlib.sha256()
                while True:
                    chunk = os.read(f, 1 << 20)
                    if not chunk:
                        break
                    h.update(chunk)
            except OSError as e:
                return skipped(rel, e)
            finally:
                os.close(f)
            sha = h.hexdigest()
        out.append([rel, "file", st.st_size, *times_ms(st), sha, st.st_uid])
        counts["entries"] += 1

    # A link is never followed, but a linked folder hides the files Files lists
    # under its path: it is named, so the mirror trashes nothing under it, and
    # the rest of the scan stays complete.
    linked = []

    def linked_folder(rel, is_dir):
        try:
            folder = is_dir(follow_symlinks=True)
        except OSError:
            folder = False
        if folder and not ignored(rel, rules, True):
            linked.append(rel)

    def walk(fd, prefix):
        try:
            entries = sorted(os.scandir(fd), key=lambda e: e.name)
        except OSError:
            return skipped()
        for entry in entries:
            if full():
                return
            rel = prefix + entry.name if prefix else entry.name
            try:
                st = entry.stat(follow_symlinks=False)
            except OSError:
                skipped()
                continue
            if not prefix and entry.name == ".studio":
                continue
            if stat.S_ISLNK(st.st_mode):
                linked_folder(rel, entry.is_dir)
                continue
            is_dir = stat.S_ISDIR(st.st_mode)
            if ignored(rel, rules, is_dir):
                continue
            if is_dir:
                try:
                    child = os.open(entry.name, DIR, dir_fd=fd)
                except OSError as e:
                    skipped(rel + "/", e)
                    continue
                out.append([rel, "directory", 0, *times_ms(st), None, st.st_uid])
                counts["entries"] += 1
                counts["dirs"] += 1
                try:
                    walk(child, rel + "/")
                finally:
                    os.close(child)
            elif stat.S_ISREG(st.st_mode):
                emit_file(rel, fd, entry.name, st)

    roots = spec.get("paths") or [None]
    for start in roots:
        if full():
            break
        if start is None:
            fd = os.open(ROOT, DIR)
            walk(fd, "")
            os.close(fd)
            continue
        try:
            fd, name = walk_parent(start)
            st = lstat_at(name, fd)
        except FileNotFoundError:
            continue
        except OSError as e:
            # A requested path the app principal may not reach is named too,
            # or a refresh of exactly that folder says nothing about why.
            skipped(start, e)
            continue
        if st is not None and stat.S_ISLNK(st.st_mode):
            linked_folder(start, lambda follow_symlinks: stat.S_ISDIR(os.stat(name, dir_fd=fd).st_mode))
            continue
        if st is None or ignored(start, rules, stat.S_ISDIR(st.st_mode)):
            continue
        if stat.S_ISDIR(st.st_mode):
            try:
                child = os.open(name, DIR, dir_fd=fd)
            except OSError as e:
                skipped(start + "/", e)
                continue
            out.append([start, "directory", 0, *times_ms(st), None, st.st_uid])
            counts["entries"] += 1
            counts["dirs"] += 1
            walk(child, start + "/")
            os.close(child)
        elif stat.S_ISREG(st.st_mode):
            emit_file(start, fd, name, st)
    done({"result": "scan", "entries": out, "complete": state["complete"], "capped": state["capped"], "unreadable": unreadable, "linked": linked})

def seed_rules(args):
    # Scanner argv (name:x, dir-name:x, path:a/b, dir-path:a/b), the
    # negation-safe rules the turn-end share walk also prunes.
    rules = []
    for arg in args:
        folders_only = arg.startswith("dir-")
        kind, _, pattern = (arg[4:] if folders_only else arg).partition(":")
        if kind in ("name", "path") and pattern:
            rules.append({"kind": kind, "pattern": pattern, "directoryOnly": folders_only})
    return rules

def seed_entries(sfd, prefix, rules):
    for entry in os.scandir(sfd):
        st = entry.stat(follow_symlinks=False)
        rel = prefix + entry.name
        if not ignored(rel, rules, stat.S_ISDIR(st.st_mode)):
            yield entry.name, rel, st

def seed_bytes(sfd, prefix, rules, block):
    total = 0
    for name, rel, st in seed_entries(sfd, prefix, rules):
        if stat.S_ISDIR(st.st_mode):
            src = open_dir(name, sfd)
            try:
                total += block + seed_bytes(src, rel + "/", rules, block)
            finally:
                os.close(src)
        elif stat.S_ISREG(st.st_mode):
            total += -(-st.st_size // block) * block
    return total

def seed_tree(sfd, dfd, prefix, rules):
    for name, rel, st in seed_entries(sfd, prefix, rules):
        if stat.S_ISLNK(st.st_mode):
            os.symlink(os.readlink(name, dir_fd=sfd), name, dir_fd=dfd)
        elif stat.S_ISDIR(st.st_mode):
            src = open_dir(name, sfd)
            os.mkdir(name, 0o700, dir_fd=dfd)
            dst = os.open(name, DIR, dir_fd=dfd)
            try:
                seed_tree(src, dst, rel + "/", rules)
                os.fchmod(dst, stat.S_IMODE(os.fstat(src).st_mode))
                os.utime(dst, ns=(st.st_atime_ns, st.st_mtime_ns))
            finally:
                os.close(src)
                os.close(dst)
        elif stat.S_ISREG(st.st_mode):
            # O_NONBLOCK: a FIFO swapped in mid-copy must not hang the open.
            src = os.open(name, os.O_RDONLY | os.O_NONBLOCK | NF, dir_fd=sfd)
            try:
                fst = os.fstat(src)
                if not stat.S_ISREG(fst.st_mode):
                    done({"error": "not_file"}, ${PROJECT_DRIVE_OPS_ERROR_EXIT})
                dst = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | NF, 0o600, dir_fd=dfd)
                try:
                    copy(src, dst, sync=False)
                    os.fchmod(dst, stat.S_IMODE(fst.st_mode))
                    os.utime(dst, ns=(fst.st_atime_ns, fst.st_mtime_ns))
                finally:
                    os.close(dst)
            finally:
                os.close(src)

# The copy lands on the VM's own disk, far smaller than the project Drive it
# reads: it is sized first and refused, before a byte is written, when it would
# leave less than RESERVE bytes free, the floor every chat needs to start. The
# caller runs one seed at a time per VM, so a sizing sees the copies before it.
def op_seed(dst, reserve, *ignore):
    rules = seed_rules(ignore)
    sfd, dfd = os.open(ROOT, DIR), os.open(dst, DIR)
    disk = os.statvfs(dfd)
    free = disk.f_bavail * disk.f_frsize
    needed = seed_bytes(sfd, "", rules, disk.f_frsize)
    if needed + int(reserve) > free:
        done({"error": "${PROJECT_DRIVE_SEED_NO_SPACE}", "needed": needed, "free": free}, ${PROJECT_DRIVE_OPS_ERROR_EXIT})
    try:
        seed_tree(sfd, dfd, "", rules)
    except OSError as e:
        if e.errno != errno.ENOSPC:
            raise
        # Something else filled the disk after the sizing: the earlier sizes no longer hold.
        done({"error": "${PROJECT_DRIVE_SEED_NO_SPACE}"}, ${PROJECT_DRIVE_OPS_ERROR_EXIT})
    done({"result": "seeded"})

try:
    {"write": op_write, "read": op_read, "rename": op_rename, "mkdir": op_mkdir,
     "remove": op_remove, "scan": op_scan, "seed": op_seed, "readmany": op_readmany,
     "export": op_export}[OP](*ARGS)
except SystemExit:
    raise
except LinkRefused:
    done({"error": "symlink"}, 3)
except OSError as e:
    if e.errno == errno.ELOOP:
        link_refusal()
    done({"error": "${PROJECT_DRIVE_OS_ERROR}", "errno": e.errno}, ${PROJECT_DRIVE_OPS_ERROR_EXIT})
`;

/**
 * The root side of the conditional replace's writer check, started by the
 * launcher beside the app-lane ops script for that one command
 * (`withProjectDriveWriterProbe`) with the Drive root as its one argument and
 * its end of a SOCK_SEQPACKET socket pair as stdin. Each chat runs as its own
 * uid and the app principal may not lease another uid's file, so root does:
 * for each `lease` message carrying one descriptor, a regular file on the
 * Drive's device, it asks the kernel for a read lease (`F_SETLEASE`
 * `F_RDLCK`). The kernel grants it only while no open file anywhere has the
 * file open for writing — every descriptor of it, a forked child's inherited
 * copy, one in flight over a socket and a shared writable mapping included —
 * so "0" means no writer and the lease stays held until the next `lease` or
 * `release`; "1" means a writer holds it (`EAGAIN`). `check` asks whether the
 * held lease is still unbroken ("0"): a write-open since it was taken breaks
 * it ("1"); the opener waits for the release (or the kernel's lease-break
 * time), and the break's SIGIO is ignored so the probe outlives it. A lease
 * belongs to the open file, which the asker may still hold too, so root
 * unlocks it explicitly on every release and exit, never only by closing its
 * descriptor. Anything
 * else (no descriptor, a foreign device, a file system without leases, a
 * `check` with no lease held) is "?", which fails the save or keeps the page,
 * and ends the probe. The asker is untrusted: root only fstats and leases the
 * descriptor, keeps at most one lease and for at most `HOLD_SECONDS` without
 * a message, answers at most `MAX_MESSAGES` messages (one replace's worth:
 * three leases, two checks, three releases), ends at EOF, which releases
 * everything, and never prints: its stdout and stderr are /dev/null.
 */
export const PROJECT_DRIVE_WRITER_PROBE_SCRIPT = String.raw`
import errno, fcntl, os, signal, socket, stat, sys
F_SETLEASE = 1024
F_GETLEASE = 1025
MAX_MESSAGES = 8
HOLD_SECONDS = 10
signal.signal(signal.SIGIO, signal.SIG_IGN)

def received(ancillary):
    fds = []
    for level, kind, data in ancillary:
        if level == socket.SOL_SOCKET and kind == socket.SCM_RIGHTS:
            usable = len(data) - len(data) % 4
            fds.extend(int.from_bytes(data[i:i + 4], sys.byteorder, signed=True) for i in range(0, usable, 4))
    return fds

def lease(fd, drive_dev):
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode) or st.st_dev != drive_dev:
        return b"?\n"
    try:
        fcntl.fcntl(fd, F_SETLEASE, fcntl.F_RDLCK)
    except OSError as e:
        return b"1\n" if e.errno == errno.EAGAIN else b"?\n"
    return b"0\n"

# A lease belongs to the open file the descriptor names, which the asker may
# still hold too, so closing root's copy alone would not end it: it is
# unlocked first, on every path.
def release(fd):
    try:
        fcntl.fcntl(fd, F_SETLEASE, fcntl.F_UNLCK)
    except OSError:
        pass  # Already gone: the kernel ended a lease whose break timed out.
    os.close(fd)

HELD = []

def serve():
    drive_dev = os.stat(sys.argv[1], follow_symlinks=False).st_dev
    asker = socket.socket(fileno=0)
    for _ in range(MAX_MESSAGES):
        held = HELD[0] if HELD else None
        asker.settimeout(HOLD_SECONDS if held is not None else None)
        message, ancillary, flags, _ = asker.recvmsg(16, socket.CMSG_SPACE(4))
        fds = received(ancillary)
        answer = b"?\n"
        if message == b"check\n" and not fds and held is not None:
            answer = b"0\n" if fcntl.fcntl(held, F_GETLEASE) == fcntl.F_RDLCK else b"1\n"
            asker.send(answer)
            continue
        if HELD:
            release(HELD.pop())
        if not message:
            return
        if message == b"release\n" and not fds:
            continue
        if message == b"lease\n" and len(fds) == 1 and not flags & (socket.MSG_TRUNC | socket.MSG_CTRUNC):
            try:
                answer = lease(fds[0], drive_dev)
            except OSError:
                pass
            if answer == b"0\n":
                HELD.append(fds.pop())
        for fd in fds:
            os.close(fd)
        asker.send(answer)
        if answer == b"?\n":
            return

# Any failure (a gone asker, a timeout, a bad Drive root) ends the probe, and
# with it the lease it held.
try:
    serve()
except Exception:
    pass
finally:
    while HELD:
        release(HELD.pop())
`;
