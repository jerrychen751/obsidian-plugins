import ast
import base64
import io
import json
import linecache
import os
import sys
import traceback
import types
import warnings

# The plugin reads protocol lines from the original stdout. Programs the user's code starts inherit
# fd 1, so it is pointed at stderr, where their output cannot be mistaken for a protocol line.
protocol = os.fdopen(os.dup(1), "w")
os.dup2(2, 1)
# They inherit fd 0 too, and one that reads its input would swallow the next block's command, so fd 0 becomes an empty file.
commands = os.fdopen(os.dup(0), encoding="utf-8")
empty = os.open(os.devnull, os.O_RDONLY)
os.dup2(empty, 0)
os.close(empty)
sys.stdin = io.StringIO()
os.environ.setdefault("MPLBACKEND", "Agg")
warnings.filterwarnings("ignore", message=".*non-interactive.*")

count = 0
# Blocks run in a module registered as __main__, as a script does, so pickle and typing can look up what they define.
main = types.ModuleType("__main__")
sys.modules["__main__"] = main
names = main.__dict__


def send(message: dict[str, object]) -> None:
    protocol.write(json.dumps(message) + "\n")
    protocol.flush()


class Stream(io.TextIOBase):
    def __init__(self, kind: str) -> None:
        self.kind = kind

    def writable(self) -> bool:
        return True

    def write(self, text: str) -> int:
        if text:
            send({"type": self.kind, "text": text})
        return len(text)


def run_block(code: str) -> None:
    # linecache lets a traceback show the source line, although the block is not a file. Each block gets
    # its own name, so a traceback through a function from an earlier block shows that block's source.
    name = f"<block {count}>"
    linecache.cache[name] = (len(code), None, code.splitlines(True), name)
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
        for number in pyplot.get_fignums():
            buffer = io.BytesIO()
            pyplot.figure(number).savefig(buffer, format="png", dpi=144, bbox_inches="tight")
            send({"type": "image", "base64": base64.b64encode(buffer.getvalue()).decode("ascii")})
    finally:
        pyplot.close("all")


def report_error(error: BaseException) -> None:
    trace = error.__traceback__
    while trace is not None and not trace.tb_frame.f_code.co_filename.startswith("<block "):
        trace = trace.tb_next
    traceback.print_exception(type(error), error, trace)


sys.stdout = Stream("stdout")
sys.stderr = Stream("stderr")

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
        sys.stderr.write("KeyboardInterrupt\n")
        code = 130
    except SystemExit as error:
        # As the interpreter does: a number is the exit code, and anything else is printed and counts as a failure.
        if error.code is None or isinstance(error.code, int):
            code = int(error.code or 0)
        else:
            sys.stderr.write(f"{error.code}\n")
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
    # Programs the block started write to fd 2 directly. This character after their output tells the plugin it has all of it.
    os.write(2, b"\x1e")
