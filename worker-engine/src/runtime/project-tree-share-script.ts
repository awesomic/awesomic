/**
 * The once-per-boot project tree walk, as root, shared by the host lane
 * (`HOST_CHAT_PREPARE_COMMAND`) and the project VM (`VERCEL_CHAT_PREPARE_COMMAND`):
 * every entry joins the project group; folders become group-writable and
 * setgid, files group-readable/writable (and group-executable when their owner
 * may execute them). Argv: the tree, then the project gid.
 *
 * It never follows a symlink and never acts on a path: every entry is opened
 * by name relative to its parent folder's fd with `O_NOFOLLOW` and changed
 * through its own fd, and a link (`ELOOP`) or socket (`ENXIO`) is only
 * regrouped in place (`lchown`). A chat that swaps an entry for a link
 * mid-walk changes nothing outside the tree. Folders on another file system
 * are skipped.
 *
 * The walk is iterative: one open fd per folder level, never Python recursion,
 * so any depth below the hard open-file limit is walked (a recursive walk raised
 * `RecursionError` past ~1000 levels and would have failed every preparation of
 * the project). Only an entry removed mid-walk is passed over; any other
 * failure ends the walk with an error, so the caller's preparation fails
 * closed and its once-per-boot marker is not written. It raises its soft
 * open-file limit to the hard one; where that raise is refused (a hard limit
 * reported as unlimited, as on macOS) it keeps the soft limit, and a deeper
 * tree then fails closed with `EMFILE`.
 */
export const PROJECT_TREE_SHARE_SCRIPT = [
  "import errno, os, resource, stat, sys",
  "top, gid = sys.argv[1], int(sys.argv[2])",
  "soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)",
  "if soft != hard:",
  "    try: resource.setrlimit(resource.RLIMIT_NOFILE, (hard, hard))",
  "    except (ValueError, OSError): pass",
  "OPEN = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_NOCTTY | os.O_CLOEXEC",
  "def share(fd, extra):",
  "    if os.fstat(fd).st_gid != gid: os.fchown(fd, -1, gid)",
  "    mode = stat.S_IMODE(os.fstat(fd).st_mode)",
  "    want = mode | extra | (0o010 if extra == 0o060 and mode & 0o100 else 0)",
  "    if want != mode: os.fchmod(fd, want)",
  "def regroup(name, dirfd):",
  "    try: os.chown(name, -1, gid, dir_fd=dirfd, follow_symlinks=False)",
  "    except FileNotFoundError: pass",
  "def enter(fd):",
  "    share(fd, 0o2070)",
  "    return fd, os.listdir(fd)",
  "root = os.open(top, OPEN | os.O_DIRECTORY)",
  "dev = os.fstat(root).st_dev",
  "stack = [enter(root)]",
  "while stack:",
  "    dirfd, names = stack[-1]",
  "    if not names:",
  "        os.close(dirfd); stack.pop(); continue",
  "    name = names.pop()",
  "    try: fd = os.open(name, OPEN, dir_fd=dirfd)",
  "    except FileNotFoundError: continue",
  "    except OSError as error:",
  "        if error.errno in (errno.ELOOP, errno.ENXIO): regroup(name, dirfd); continue",
  "        raise",
  "    st = os.fstat(fd)",
  "    if st.st_dev != dev: os.close(fd); continue",
  "    if stat.S_ISDIR(st.st_mode):",
  "        try: stack.append(enter(fd))",
  "        except BaseException: os.close(fd); raise",
  "        continue",
  "    try:",
  "        if stat.S_ISREG(st.st_mode): share(fd, 0o060)",
  "        elif st.st_gid != gid: os.fchown(fd, -1, gid)",
  "    finally: os.close(fd)",
].join("\n");
