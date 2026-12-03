import fcntl
import os
import pty
import select
import struct
import sys
import termios

# Usage: pty_helper.py <shell> <rows> <cols>
# fd 0 carries keystrokes, fd 1 the terminal's output, fd 3 one "rows cols" line per resize.
CONTROL = 3
shell, rows, cols = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])


def pack_size(rows: int, cols: int) -> bytes:
    return struct.pack("HHHH", rows, cols, 0, 0)


pid, master = pty.fork()
if pid == 0:
    # In the child, fd 0 is the new terminal. The size must be set before the shell draws its first prompt.
    fcntl.ioctl(0, termios.TIOCSWINSZ, pack_size(rows, cols))
    os.close(CONTROL)
    # A leading dash in argv[0] makes it a login shell, which reads the same profile files Terminal.app does.
    os.execvp(shell, ["-" + os.path.basename(shell)])

# A large paste fills the terminal's input buffer while the shell is busy echoing it back. Writes to the shell
# therefore never block: what does not fit waits in unsent, and no more keystrokes are read until it is gone.
os.set_blocking(master, False)
unsent = b""
pending = b""
while True:
    try:
        ready, writable, _ = select.select([CONTROL, master] if unsent else [0, CONTROL, master], [master] if unsent else [], [])
    except InterruptedError:
        continue
    if writable:
        try:
            unsent = unsent[os.write(master, unsent):]
        except BlockingIOError:
            pass
    if master in ready:
        try:
            data = os.read(master, 65536)
        except BlockingIOError:
            continue
        except OSError:
            # Reading fails once the shell has exited and closed its side.
            break
        if not data:
            break
        os.write(1, data)
    if 0 in ready:
        data = os.read(0, 65536)
        # An empty read means Obsidian closed the pipe or died, so the shell must not outlive it.
        if not data:
            break
        unsent = data
    if CONTROL in ready:
        chunk = os.read(CONTROL, 1024)
        if not chunk:
            break
        *lines, pending = (pending + chunk).split(b"\n")
        for line in lines:
            new_rows, new_cols = line.split()
            fcntl.ioctl(master, termios.TIOCSWINSZ, pack_size(int(new_rows), int(new_cols)))

os.close(master)
