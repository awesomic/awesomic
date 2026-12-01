import errno
import os
import sys

READY_MESSAGE = "READY"
START_MESSAGE = b"START\n"
ERROR_PREFIX = "IMAGE_WRITE_ERROR:"


def fail(code: str) -> None:
    sys.stderr.write(f"{ERROR_PREFIX}{code}\n")
    raise SystemExit(1)


def open_output_directory(workspace_root: str, output_dir: str) -> int:
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    current_fd = os.open(workspace_root, flags)
    try:
        for segment in output_dir.split("/"):
            if not segment or segment in (".", ".."):
                fail("EINVAL")
            try:
                next_fd = os.open(segment, flags, dir_fd=current_fd)
            except FileNotFoundError:
                try:
                    os.mkdir(segment, 0o755, dir_fd=current_fd)
                except FileExistsError:
                    pass
                next_fd = os.open(segment, flags, dir_fd=current_fd)
            os.close(current_fd)
            current_fd = next_fd
        return current_fd
    except BaseException:
        os.close(current_fd)
        raise


def write_image(directory_fd: int, filename: str) -> None:
    if not filename or os.path.basename(filename) != filename or filename in (".", ".."):
        fail("EINVAL")

    file_fd = -1
    try:
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
        file_fd = os.open(filename, flags, 0o644, dir_fd=directory_fd)
        while True:
            chunk = sys.stdin.buffer.read(1024 * 1024)
            if not chunk:
                break
            offset = 0
            while offset < len(chunk):
                written = os.write(file_fd, chunk[offset:])
                if written == 0:
                    raise OSError(errno.EIO, "image write made no progress")
                offset += written
    except BaseException:
        if file_fd >= 0:
            os.close(file_fd)
            file_fd = -1
            try:
                os.unlink(filename, dir_fd=directory_fd)
            except OSError:
                pass
        raise
    finally:
        if file_fd >= 0:
            os.close(file_fd)


def main() -> None:
    if len(sys.argv) < 4:
        fail("EINVAL")

    directory_fd = -1
    try:
        mode = sys.argv[1]
        directory_fd = open_output_directory(sys.argv[2], sys.argv[3])
        if mode == "prepare" and len(sys.argv) == 4:
            return
        if mode != "write" or len(sys.argv) != 5:
            fail("EINVAL")

        print(READY_MESSAGE, flush=True)
        sys.stdout.close()
        if sys.stdin.buffer.readline() != START_MESSAGE:
            fail("EPROTO")
        write_image(directory_fd, sys.argv[4])
    except OSError as error:
        fail(errno.errorcode.get(error.errno, "EIO"))
    finally:
        if directory_fd >= 0:
            os.close(directory_fd)


if __name__ == "__main__":
    main()
