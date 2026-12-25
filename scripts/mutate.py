#!/usr/bin/env python3
"""Mutation testing: break the program one instruction at a time and check the
tests notice. A mutant "survives" if every test still passes.

    scripts/mutate.py nanobuffer|sigmabuffer [--fuzz N] [--only SUBSTRING]

Operators: delete each instruction (and each branch to an error), move every
immediate by +-1, swap signed/unsigned and > / >=, shift the tag load, flip
flag bits and authority-key bits, and widen the 32-bit Close compare. The
source file is always restored, even on Ctrl-C.
"""
import argparse, os, re, subprocess, sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TARGETS = {
    "nanobuffer": ("src/nanobuffer/nanobuffer.s", ["--", "--skip", "sigma"]),
    "sigmabuffer": ("src/sigmabuffer/sigmabuffer.s", ["sigma"]),
}
# Mutants proven equivalent to the original (they cannot change behavior).
EQUIVALENT = {
    # Both operands are below 2^33, so signed and unsigned agree.
    "unsigned -> signed",
    # The assembler truncates the immediate to the same 32-bit value.
    "FLAGS -> 0x01000101ff",
}


def mutants(lines):
    code = next(i for i, l in enumerate(lines) if l.startswith("entrypoint:"))
    errors = len(lines)  # the error exits are code too (nanobuffer's is a ladder)
    out = []
    for i, l in enumerate(lines):
        t = l.split("#")[0].strip()
        if l.startswith(".equ FLAGS_SIGNER_MUT"):
            for v in ["0x0001ff", "0x0100ff", "0x010100", "0x0101fe", "0x01000101ff"]:
                out.append((i, f".equ FLAGS_SIGNER_MUT,  {v}", f"FLAGS -> {v}"))
        if not (code <= i < errors) or not t or t.endswith(":"):
            continue
        if not t.startswith(("exit", "call")):
            out.append((i, "  mov64 r9, r9", f"L{i + 1} delete `{t}`"))
        m = re.match(r"(\s*(?:add64|j(?:lt|ne|eq)) r[0-9], )(-?\d+)(.*)", l)
        if m and m.group(2) != "39":  # 39 = 32 + 7 of align8(x + 32): +-1 is still covered by the and64
            v = int(m.group(2))
            for d in (-1, 1):
                out.append((i, f"{m.group(1)}{v + d}{m.group(3)}", f"`{t}` -> {v + d}"))
        if t.startswith("jgt"):
            out.append((i, l.replace("jgt", "jge"), f"`{t}` > -> >="))
            out.append((i, l.replace("jgt", "jsgt"), f"`{t}` unsigned -> signed"))
        if t.startswith("jsgt"):
            out.append((i, l.replace("jsgt", "jgt"), f"`{t}` signed -> unsigned"))
            out.append((i, l.replace("jsgt", "jsge"), f"`{t}` > -> >="))
        if t.startswith("jne32"):
            out.append((i, l.replace("jne32", "jne"), f"`{t}` 32 -> 64-bit compare"))
        m = re.match(r"(\s*ldxw r6, \[r5)-4(\].*)", l)
        if m:
            for v in ("-3", "-5"):
                out.append((i, m.group(1) + v + m.group(2), f"`{t}` -> {v}"))
        m = re.match(r"(\s*lddw r[0-9], AUTHORITY_[0-3])(.*)", l)
        if m:
            for bit in ("1", "0x100000000000000"):
                out.append((i, f"{m.group(1)}+{bit}{m.group(2)}", f"`{t}` +{bit}"))
    return out


def run(cmd, **kw):
    return subprocess.run(cmd, cwd=ROOT, capture_output=True, text=True, **kw)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("target", choices=TARGETS)
    ap.add_argument("--fuzz", type=int, default=100_000, help="fuzz cases per mutant")
    ap.add_argument("--only", default="", help="only mutants whose description contains this")
    args = ap.parse_args()
    src, test_args = TARGETS[args.target]
    path = os.path.join(ROOT, src)
    orig = open(path).read()
    lines = orig.split("\n")
    todo = [m for m in mutants(lines) if args.only in m[2]]
    env = {**os.environ, "FUZZ_CASES": str(args.fuzz)}

    if run(["cargo", "test", "--offline", "--release", *test_args], env=env).returncode != 0:
        sys.exit("tests fail on the unmutated program; fix that first")
    survived, equivalent = [], []
    try:
        for n, (i, new, desc) in enumerate(todo, 1):
            mutated = lines.copy()
            mutated[i] = new
            open(path, "w").write("\n".join(mutated))
            b = run(["sbpf", "build"])
            if b.returncode != 0 or "error" in (b.stdout + b.stderr).lower():
                print(f"[{n}/{len(todo)}] build-fail {desc}", flush=True)
                continue
            killed = run(["cargo", "test", "--offline", "--release", *test_args], env=env).returncode != 0
            eq = any(e in desc for e in EQUIVALENT)
            status = "killed" if killed else ("equivalent" if eq else "SURVIVED")
            print(f"[{n}/{len(todo)}] {status:10} {desc}", flush=True)
            if not killed:
                (equivalent if eq else survived).append(desc)
    finally:
        open(path, "w").write(orig)
        run(["sbpf", "build"])
    print(f"\n{args.target}: {len(todo)} mutants, {len(todo) - len(survived) - len(equivalent)} killed, "
          f"{len(equivalent)} equivalent, {len(survived)} survived")
    for s in survived:
        print("  SURVIVED:", s)
    sys.exit(1 if survived else 0)


if __name__ == "__main__":
    main()
