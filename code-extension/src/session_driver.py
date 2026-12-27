from __future__ import annotations

import sys

# Remove cwd/empty path entries before importing stdlib so a note folder file like json.py cannot hijack startup (even via PYTHONPATH).
_builtin_os = __import__("nt") if "nt" in sys.builtin_module_names else __import__("posix")
_cwd_path = _builtin_os.getcwd()
_removed_entries: list[tuple[int, str]] = []
for _idx in range(len(sys.path) - 1, -1, -1):
    if sys.path[_idx] in ("", ".", _cwd_path):
        _removed_entries.append((_idx, sys.path.pop(_idx)))

import ast
import base64
import io
import json
import linecache
import os
import threading
import traceback
import types
import warnings

# Restore user paths once stdlib modules are loaded so user blocks can import files beside the note.
if _removed_entries:
    for _idx, _entry in reversed(_removed_entries):
        sys.path.insert(min(_idx, len(sys.path)), _entry)
else:
    sys.path.insert(0, "")

# The plugin reads protocol lines from the original stdout. Programs the user's code starts inherit
# fd 1, so it is pointed at stderr, where their output cannot be mistaken for a protocol line.
protocol = os.fdopen(os.dup(1), "w", encoding="utf-8")
os.dup2(2, 1)
# They inherit fd 0 too, and one that reads its input would swallow the next block's command, so fd 0 becomes an empty file.
commands = os.fdopen(os.dup(0), encoding="utf-8")
empty = os.open(os.devnull, os.O_RDONLY)
os.dup2(empty, 0)
os.close(empty)
sys.stdin = io.StringIO()
os.environ.setdefault("MPLBACKEND", "Agg")
warnings.filterwarnings("ignore", message=".*non-interactive.*")

END_MARKER = os.environ.pop("CE_END_MARKER", "\x1e__CE_BLOCK_END__\x1e")
MAX_FIGURES = 20
MAX_FIGURE_BASE64_BYTES = 20 * 1024 * 1024
MAX_LINECACHE_BLOCKS = 100

send_lock = threading.Lock()
count = 0
# Blocks run in a module registered as __main__, as a script does, so pickle and typing can look up what they define.
main = types.ModuleType("__main__")
sys.modules["__main__"] = main
names = main.__dict__


def send(message: dict[str, object]) -> None:
    line = json.dumps(message) + "\n"
    with send_lock:
        protocol.write(line)
        protocol.flush()


class _ByteBuffer(io.RawIOBase):
    def __init__(self, kind: str) -> None:
        self.kind = kind

    def writable(self) -> bool:
        return True

    def write(self, data: bytes | bytearray | memoryview) -> int:
        raw = bytes(data)
        if raw:
            send({"type": self.kind, "text": raw.decode("utf-8", errors="replace")})
        return len(raw)


class Stream(io.TextIOBase):
    encoding = "utf-8"
    errors = "replace"

    def __init__(self, kind: str) -> None:
        self.kind = kind
        self.buffer = _ByteBuffer(kind)

    def writable(self) -> bool:
        return True

    def isatty(self) -> bool:
        return False

    def write(self, text: str) -> int:
        if text:
            send({"type": self.kind, "text": text})
        return len(text)


def run_block(code: str) -> None:
    # linecache lets a traceback show the source line, although the block is not a file. Each block gets
    # its own name, so a traceback through a function from an earlier block shows that block's source.
    name = f"<block {count}>"
    linecache.cache[name] = (len(code), None, code.splitlines(True), name)
    if count > MAX_LINECACHE_BLOCKS:
        linecache.cache.pop(f"<block {count - MAX_LINECACHE_BLOCKS}>", None)
    tree = ast.parse(code, name)
    last = tree.body.pop() if tree.body and isinstance(tree.body[-1], ast.Expr) else None
    exec(compile(tree, name, "exec"), names)
    # A block that ends in an expression shows its value, as a notebook cell does.
    if last is not None:
        value = eval(compile(ast.Expression(last.value), name, "eval"), names)
        if value is not None:
            print(repr(value))


def send_figures() -> None:
    pyplot = sys.modules.get("matplotlib.pyplot")
    if pyplot is None:
        return
    # A figure left open would show up again under the next block, so they close even when one cannot be saved.
    try:
        sent_count = 0
        sent_bytes = 0
        fignums = list(pyplot.get_fignums())
        for number in fignums:
            if sent_count >= MAX_FIGURES or sent_bytes >= MAX_FIGURE_BASE64_BYTES:
                send({"type": "stderr", "text": f"\n(truncated matplotlib figures to {sent_count})\n"})
                break
            buffer = io.BytesIO()
            pyplot.figure(number).savefig(buffer, format="png", dpi=144, bbox_inches="tight")
            encoded = base64.b64encode(buffer.getvalue()).decode("ascii")
            if sent_count > 0 and sent_bytes + len(encoded) > MAX_FIGURE_BASE64_BYTES:
                send({"type": "stderr", "text": f"\n(truncated matplotlib figures to {sent_count})\n"})
                break
            send({"type": "image", "base64": encoded})
            sent_count += 1
            sent_bytes += len(encoded)
    finally:
        pyplot.close("all")


def report_error(error: BaseException) -> None:
    trace = error.__traceback__
    while trace is not None and not trace.tb_frame.f_code.co_filename.startswith("<block "):
        trace = trace.tb_next
    formatted = "".join(traceback.format_exception(type(error), error, trace))
    try:
        sys.stderr.write(formatted)
    except Exception:
        send({"type": "stderr", "text": formatted})


default_stdout = Stream("stdout")
default_stderr = Stream("stderr")
sys.stdout = default_stdout
sys.stderr = default_stderr

while True:
    try:
        line = commands.readline()
    except KeyboardInterrupt:
        continue
    if not line:
        break
    count += 1
    code = 0
    try:
        run_block(json.loads(line)["code"])
    except KeyboardInterrupt:
        try:
            sys.stderr.write("KeyboardInterrupt\n")
        except Exception:
            send({"type": "stderr", "text": "KeyboardInterrupt\n"})
        code = 130
    except SystemExit as error:
        # As the interpreter does: a number is the exit code, and anything else is printed and counts as a failure.
        if error.code is None or isinstance(error.code, int):
            code = int(error.code or 0)
        else:
            try:
                sys.stderr.write(f"{error.code}\n")
            except Exception:
                send({"type": "stderr", "text": f"{error.code}\n"})
            code = 1
    except BaseException as error:
        report_error(error)
        code = 1
    # A block that failed halfway still shows the figures it drew.
    try:
        send_figures()
    except BaseException as error:
        report_error(error)
        code = code or 1
    send({"type": "exit", "code": code})
    # Programs the block started write to fd 2 directly. This nonce marker after their output tells the plugin it has all of it.
    os.write(2, f"{END_MARKER}:{count}\n".encode("ascii"))
