#!/bin/sh
# install.sh must define every shell function before it is called.
#
# Issue #18: the 1.8.4 snapshot block called `grab` before `fetch`/`grab`
# existed. POSIX sh does not hoist functions, and `set -e` aborted the
# script there (`grab: not found`, rc 127), so fresh installs and
# self-updates wrote nothing.
#
# Two checks:
#   1. Run install.sh in a stub far enough to finish the snapshot step.
#      curl reads this checkout (file://), the model file is a stub, and
#      mkdir refuses the real install prefixes so nothing is written under
#      /www /usr /etc /lib. On the broken script this dies at `grab`.
#   2. A static check that each function install.sh (and the other installer
#      scripts) actually executes is defined earlier in that file. Calls
#      inside a function count when that function itself runs.
set -eu
cd "$(dirname "$0")/.."
fail() { echo "FAIL: $1" >&2; exit 1; }
pass() { echo "  ok: $1"; }

# --- 1. stubbed run through the snapshot ------------------------------------
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
FAKE="$WORK/bin"
mkdir -p "$FAKE" "$WORK/rollback" "$WORK/nolegacy"
REAL_CAT=$(command -v cat)
REAL_MKDIR=$(command -v mkdir)
[ -n "$REAL_CAT" ] && [ -n "$REAL_MKDIR" ] || fail "cat and mkdir must be on PATH"
[ -x /usr/bin/curl ] || [ -x /bin/curl ] || fail "curl is required to stub the snapshot fetch"

cat > "$FAKE/cat" << EOF
#!/bin/sh
if [ "\${1:-}" = "/proc/device-tree/model" ]; then
  printf '%s\n' 'GL.iNet GL-E5800'
  exit 0
fi
exec $REAL_CAT "\$@"
EOF
cat > "$FAKE/mkdir" << EOF
#!/bin/sh
# The installer is allowed to reach its first real mkdir and no further.
# Snapshot writes stay under the temp rollback dir (or mktemp's /tmp).
for a in "\$@"; do
  case "\$a" in
    -*) ;;
    /www|/www/*|/usr|/usr/*|/etc|/etc/*|/lib|/lib/*|/bin|/bin/*|/sbin|/sbin/*)
      echo "INSTALL_ORDER_PAST_SNAPSHOT" >&2
      exit 86
      ;;
  esac
done
exec $REAL_MKDIR "\$@"
EOF
chmod +x "$FAKE/cat" "$FAKE/mkdir"

# Remember whether a real install tree is already on this machine. The stub
# must not create one. A pre-existing tree (a dev box that is also a router)
# is left alone and is not treated as a failure.
CHUNK=/www/views/gl-sdk4-ui-mudimodem.common.js.gz
had_chunk=0
[ -e "$CHUNK" ] && had_chunk=1

set +e
env \
  MUDIMODEM_BASE="file://$(pwd)" \
  MUDIMODEM_ROLLBACK_DIR="$WORK/rollback" \
  MUDIMODEM_ROLLBACK_LEGACY_BASE="$WORK/nolegacy" \
  PATH="$FAKE:/usr/sbin:/usr/bin:/sbin:/bin" \
  sh ./install.sh >"$WORK/out" 2>&1
rc=$?
set -e

if grep -q 'grab: not found' "$WORK/out"; then
  cat "$WORK/out" >&2
  fail "grab ran before it was defined (rc=$rc)"
fi
grep -q 'target OK:' "$WORK/out" || { cat "$WORK/out" >&2; fail "model check did not pass (rc=$rc)"; }
grep -q '/etc/mudimodem/rollback' "$WORK/out" \
  || { cat "$WORK/out" >&2; fail "snapshot step did not succeed (rc=$rc)"; }
grep -q 'INSTALL_ORDER_PAST_SNAPSHOT' "$WORK/out" \
  || { cat "$WORK/out" >&2; fail "install did not get past the snapshot (rc=$rc)"; }
[ "$rc" -eq 86 ] || { cat "$WORK/out" >&2; fail "expected the stub mkdir to stop install.sh (rc=$rc)"; }
# The stub exits before mkdir(2), so a machine with no install tree stays that way.
if [ "$had_chunk" -eq 0 ] && [ -e "$CHUNK" ]; then
  fail "stubbed install wrote a view chunk"
fi
pass "stubbed install.sh passes the model check and the snapshot"

# --- 2. static: defined before executed --------------------------------------
python3 - << 'PY'
import re, sys

IDENT = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
ASSIGN = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
SKIP = {
    "if", "elif", "then", "else", "fi", "for", "in", "while", "until",
    "do", "done", "case", "esac", "{", "}", "!", "time", "function",
}
INTRODUCE = {"if", "elif", "while", "until", "then", "else", "do", "{", "!", "time"}


def skip_balanced(text, i, open_ch, close_ch):
    """i points at open_ch. Return the index just after the matching close."""
    depth = 1
    i += 1
    n = len(text)
    while i < n:
        c = text[i]
        if c == "\\":
            i += 2
            continue
        if c == "'":
            i += 1
            while i < n and text[i] != "'":
                i += 1
            i = min(i + 1, n)
            continue
        if c == '"':
            i += 1
            while i < n and text[i] != '"':
                if text[i] == "\\":
                    i += 2
                    continue
                if text[i] == "$" and i + 1 < n and text[i + 1] in "({":
                    i = skip_dollar(text, i)
                    continue
                if text[i] == "`":
                    i = skip_backtick(text, i)
                    continue
                i += 1
            i = min(i + 1, n)
            continue
        if c == "$" and i + 1 < n and text[i + 1] in "({":
            i = skip_dollar(text, i)
            continue
        if c == "`":
            i = skip_backtick(text, i)
            continue
        if c == open_ch:
            depth += 1
        elif c == close_ch:
            depth -= 1
            if depth == 0:
                return i + 1
        i += 1
    raise ValueError("unbalanced %r" % open_ch)


def skip_dollar(text, i):
    nxt = text[i + 1]
    if nxt in "{(":
        return skip_balanced(text, i + 1, nxt, "}" if nxt == "{" else ")")
    return i + 1


def skip_backtick(text, i):
    i += 1
    n = len(text)
    while i < n and text[i] != "`":
        if text[i] == "\\":
            i += 2
            continue
        i += 1
    return min(i + 1, n)


def take_command_sub(text, i):
    """i at '$(' . Return (inner or '', index after the substitution)."""
    if i + 2 < len(text) and text[i + 2] == "(":
        return "", skip_dollar(text, i)  # $((arithmetic))
    end = skip_balanced(text, i + 1, "(", ")")
    return text[i + 2:end - 1], end


def peel(text):
    """Blank quotes, comments, and expansions. Collect command-sub bodies."""
    out = []
    inners = []
    i = 0
    n = len(text)
    while i < n:
        c = text[i]
        if c == "\\":
            if i + 1 < n and text[i + 1] == "\n":
                out.append("\n")
                i += 2
                continue
            out.append(" ")
            if i + 1 < n:
                out.append(" ")
            i += 2
            continue
        if c == "'":
            out.append(" ")
            i += 1
            while i < n and text[i] != "'":
                out.append("\n" if text[i] == "\n" else " ")
                i += 1
            if i < n:
                out.append(" ")
                i += 1
            continue
        if c == '"':
            out.append(" ")
            i += 1
            while i < n and text[i] != '"':
                if text[i] == "\\":
                    out.append(" ")
                    i += 1
                    if i < n:
                        out.append("\n" if text[i] == "\n" else " ")
                        i += 1
                    continue
                if text[i] == "$" and i + 1 < n and text[i + 1] == "(":
                    inner, j = take_command_sub(text, i)
                    if inner:
                        inners.append(inner)
                    while i < j:
                        out.append("\n" if text[i] == "\n" else " ")
                        i += 1
                    continue
                if text[i] == "`":
                    j = skip_backtick(text, i)
                    inners.append(text[i + 1:j - 1])
                    while i < j:
                        out.append("\n" if text[i] == "\n" else " ")
                        i += 1
                    continue
                out.append("\n" if text[i] == "\n" else " ")
                i += 1
            if i < n:
                out.append(" ")
                i += 1
            continue
        if c == "$" and i + 1 < n and text[i + 1] == "(":
            inner, j = take_command_sub(text, i)
            if inner:
                inners.append(inner)
            while i < j:
                out.append("\n" if text[i] == "\n" else " ")
                i += 1
            continue
        if c == "$" and i + 1 < n and text[i + 1] == "{":
            j = skip_dollar(text, i)
            _, nested = peel(text[i + 2:j - 1])
            inners.extend(nested)
            while i < j:
                out.append("\n" if text[i] == "\n" else " ")
                i += 1
            continue
        if c == "`":
            j = skip_backtick(text, i)
            inners.append(text[i + 1:j - 1])
            while i < j:
                out.append("\n" if text[i] == "\n" else " ")
                i += 1
            continue
        prev = out[-1] if out else " "
        if c == "#" and prev in " \t\n;|&<>(){}":
            while i < n and text[i] != "\n":
                out.append(" ")
                i += 1
            continue
        out.append(c)
        i += 1
    return "".join(out), inners


def segments(blank):
    parts = []
    buf = []
    i = 0
    n = len(blank)
    while i < n:
        if blank.startswith(";;", i) or blank.startswith("&&", i) or blank.startswith("||", i):
            parts.append("".join(buf))
            buf = []
            i += 2
            continue
        if blank[i] in "|&;\n":
            parts.append("".join(buf))
            buf = []
            i += 1
            continue
        buf.append(blank[i])
        i += 1
    parts.append("".join(buf))
    return parts


def commands_in(text):
    """Command names executed directly by text, including inside $( )."""
    found = []

    def visit(chunk):
        blank, inners = peel(chunk)
        for inner in inners:
            visit(inner)
        for seg in segments(blank):
            seg = re.sub(r"^\s*[A-Za-z0-9_*?\[\]|.-]*\)\s+", "", seg, count=1)
            toks = []
            for raw in seg.split():
                raw = raw.strip("<>")
                if raw:
                    toks.append(raw)
            i = 0
            while i < len(toks) and (ASSIGN.match(toks[i]) or toks[i] == "export"):
                i += 1
            while i < len(toks) and toks[i] in INTRODUCE:
                i += 1
            if i >= len(toks):
                continue
            tok = toks[i].strip(");")
            if tok in SKIP or tok in ("for", "case"):
                continue
            if IDENT.match(tok):
                found.append(tok)

    visit(text)
    return found


def line_of(text, off):
    return text.count("\n", 0, off) + 1


def find_functions(text):
    """Return (functions, toplevel_masked). functions: (name, def_line, body)."""
    funcs = []
    masked = list(text)
    pos = 0
    n = len(text)
    while pos < n:
        at_bol = pos == 0 or text[pos - 1] == "\n"
        if at_bol:
            m = re.match(r"[ \t]*([A-Za-z_][A-Za-z0-9_]*)\(\)", text[pos:])
            if m:
                j = pos + m.end()
                k = j
                while k < n and text[k] in " \t":
                    k += 1
                if k < n and text[k] == "\n":
                    # name()\n{  — the brace may be on the next line
                    k2 = k + 1
                    while k2 < n and text[k2] in " \t\n":
                        if text[k2] == "\n":
                            k2 += 1
                            continue
                        break
                    # only treat a following { at the start of the next line
                    line_end = text.find("\n", k + 1)
                    if line_end < 0:
                        line_end = n
                    nxt = text[k + 1:line_end].strip()
                    if nxt.startswith("{"):
                        k = text.find("{", k + 1)
                if k < n and text[k] == "{":
                    end = skip_balanced(text, k, "{", "}")
                    body = text[k:end]
                    funcs.append((m.group(1), line_of(text, pos), body))
                    for t in range(pos, end):
                        if masked[t] != "\n":
                            masked[t] = " "
                    pos = end
                    continue
        # advance one line when this line is not a function
        nl = text.find("\n", pos)
        pos = n if nl < 0 else nl + 1
    return funcs, "".join(masked)


def check(text, filename):
    funcs, masked = find_functions(text)
    defs = {}
    graph = {name: set() for name, _, _ in funcs}
    for name, line, body in funcs:
        if name in defs:
            # a later definition replaces it for calls after that line; keep the first
            # line so a call between the two is still "before" the second. First wins
            # is enough: these scripts define each helper once.
            pass
        else:
            defs[name] = line
        for cmd in commands_in(body):
            graph[name].add(cmd)

    def reaches(name, acc):
        for nxt in graph.get(name, ()):
            if nxt in defs and nxt not in acc:
                acc.add(nxt)
                reaches(nxt, acc)

    errors = []
    # masked keeps line breaks, so splitlines matches the original numbers
    for lineno, line in enumerate(masked.splitlines(), 1):
        for cmd in commands_in(line):
            if cmd not in defs:
                continue
            if defs[cmd] > lineno:
                errors.append(
                    "%s:%d: %s is called before it is defined (definition at line %d)"
                    % (filename, lineno, cmd, defs[cmd])
                )
            acc = set()
            reaches(cmd, acc)
            for r in sorted(acc):
                if defs[r] > lineno:
                    errors.append(
                        "%s:%d: %s reaches %s, which is not defined until line %d"
                        % (filename, lineno, cmd, r, defs[r])
                    )
    return errors


def expect_errors(label, text):
    errs = check(text, label)
    if not errs:
        sys.exit("FAIL: checker missed a use-before-definition in fixture %s" % label)


def expect_clean(label, text):
    errs = check(text, label)
    if errs:
        sys.exit("FAIL: checker flagged a valid fixture %s:\n%s" % (label, "\n".join(errs)))


expect_errors("call-before-def", "grab file\nfetch() { :; }\ngrab() { fetch \"$1\"; }\n")
expect_clean("def-before-call", "fetch() { :; }\ngrab() { fetch \"$1\"; }\ngrab file\n")
expect_clean("forward-ref-called-later", "foo() { bar; }\nbar() { :; }\nfoo\n")
expect_errors("forward-ref-called-too-soon", "foo() { bar; }\nfoo\nbar() { :; }\n")
expect_clean("same-line-define-then-call", "foo() { :; }; foo\n")
expect_errors("call-then-define", "foo\nfoo() { :; }\n")
expect_clean("case-arm", "foo() { :; }\ncase x in\n  *) foo ;;\nesac\n")
expect_clean("command-sub", "foo() { :; }\nX=$(foo)\n")

scripts = [
    "install.sh",
    "uninstall.sh",
    "tools/deploy.sh",
    "src/sbin/mudimodem-selfupdate",
]
failed = False
for path in scripts:
    text = open(path).read()
    if path == "install.sh" and "grab()" not in text:
        sys.exit("FAIL: install.sh no longer defines grab(); the checker cannot see it")
    errs = check(text, path)
    if errs:
        failed = True
        print("\n".join(errs), file=sys.stderr)
if failed:
    sys.exit(1)
print("static OK")
PY
pass "fetch/grab and the other installer functions are defined before use"

echo "install order OK"
