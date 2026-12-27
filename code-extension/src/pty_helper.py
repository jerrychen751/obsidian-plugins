import fcntl
import os
import pty
import selectors
import signal
import struct
import sys
import termios
import time

# Usage: pty_helper.py <shell> <rows> <cols>
# fd 0 carries keystrokes, fd 1 the terminal's output, fd 3 one "rows cols" line per resize.
CONTROL = 3
MAX_PENDING_CONTROL = 4096


def clamp_dim(value: int) -> int:
    return max(1, min(65535, value))


def pack_size(rows: int, cols: int) -> bytes:
    return struct.pack("HHHH", clamp_dim(rows), clamp_dim(cols), 0, 0)


def write_all(fd: int, data: bytes) -> bool:
    view = memoryview(data)
    written = 0
    while written < len(view):
        try:
            n = os.write(fd, view[written:])
            if n <= 0:
                return False
            written += n
        except InterruptedError:
            continue
        except (BrokenPipeError, OSError):
            return False
    return True


shell = sys.argv[1]
rows = clamp_dim(int(sys.argv[2]))
cols = clamp_dim(int(sys.argv[3]))

pid, master = pty.fork()
if pid == 0:
    # In the child, fd 0 is the new terminal. The size must be set before the shell draws its first prompt.
    try:
        fcntl.ioctl(0, termios.TIOCSWINSZ, pack_size(rows, cols))
    except OSError:
        pass
    try:
        os.close(CONTROL)
    except OSError:
        pass
    # A leading dash in argv[0] makes it a login shell, which reads the same profile files Terminal.app does.
    try:
        os.execvp(shell, ["-" + os.path.basename(shell)])
    except OSError as error:
        try:
            os.write(2, f"Could not start shell {shell}: {error}\n".encode("utf-8", errors="replace"))
        except OSError:
            pass
        os._exit(127)

class _StopRequested(BaseException):
    pass


def terminate_child() -> None:
    for sig in (signal.SIGHUP, signal.SIGTERM):
        try:
            os.killpg(pid, sig)
        except OSError:
            pass
    deadline = time.monotonic() + 0.5
    while time.monotonic() < deadline:
        try:
            waited_pid, _ = os.waitpid(pid, os.WNOHANG)
            if waited_pid == pid:
                return
        except ChildProcessError:
            return
        time.sleep(0.02)
    try:
        os.killpg(pid, signal.SIGKILL)
    except OSError:
        pass
    try:
        os.waitpid(pid, os.WNOHANG)
    except ChildProcessError:
        pass


def handle_stop(_signum: int, _frame: object) -> None:
    raise _StopRequested()


signal.signal(signal.SIGTERM, handle_stop)
signal.signal(signal.SIGHUP, handle_stop)

# A large paste fills the terminal's input buffer while the shell is busy echoing it back. Writes to the shell
# therefore never block: what does not fit waits in unsent, and no more keystrokes are read until it is gone.
os.set_blocking(master, False)
selector = selectors.DefaultSelector()
unsent = b""
pending = b""

try:
    while True:
        for key in list(selector.get_map().values()):
            selector.unregister(key.fileobj)
        selector.register(CONTROL, selectors.EVENT_READ)
        selector.register(master, selectors.EVENT_READ | (selectors.EVENT_WRITE if unsent else 0))
        if not unsent:
            selector.register(0, selectors.EVENT_READ)
        try:
            events = selector.select()
        except InterruptedError:
            continue
        done = False
        for key, mask in events:
            if key.fileobj == master and (mask & selectors.EVENT_WRITE):
                try:
                    unsent = unsent[os.write(master, unsent):]
                except BlockingIOError:
                    pass
                except OSError:
                    done = True
                    break
            if key.fileobj == master and (mask & selectors.EVENT_READ):
                try:
                    data = os.read(master, 65536)
                except BlockingIOError:
                    continue
                except OSError:
                    # Reading fails once the shell has exited and closed its side.
                    done = True
                    break
                if not data or not write_all(1, data):
                    done = True
                    break
            if key.fileobj == 0 and (mask & selectors.EVENT_READ):
                try:
                    data = os.read(0, 65536)
                except OSError:
                    done = True
                    break
                # An empty read means Obsidian closed the pipe or died, so the shell must not outlive it.
                if not data:
                    done = True
                    break
                unsent = data
            if key.fileobj == CONTROL and (mask & selectors.EVENT_READ):
                try:
                    chunk = os.read(CONTROL, 1024)
                except OSError:
                    done = True
                    break
                if not chunk:
                    done = True
                    break
                combined = pending + chunk
                if len(combined) > MAX_PENDING_CONTROL:
                    combined = combined[-MAX_PENDING_CONTROL:]
                *lines, pending = combined.split(b"\n")
                for line in lines:
                    parts = line.split()
                    if len(parts) != 2:
                        continue
                    try:
                        new_rows, new_cols = int(parts[0]), int(parts[1])
                        fcntl.ioctl(master, termios.TIOCSWINSZ, pack_size(new_rows, new_cols))
                    except (ValueError, OSError):
                        pass
        if done:
            break
except _StopRequested:
    pass
finally:
    selector.close()
    try:
        os.close(master)
    except OSError:
        pass
    terminate_child()
