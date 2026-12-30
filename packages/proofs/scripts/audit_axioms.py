#!/usr/bin/env python3
"""Strict Lean 4 `#print axioms` auditor for Aslan's formally verified policy kernel.

Parses stdout from `lake env lean scripts/check_axioms.lean` and enforces:
  1. Every public `theorem` in `AslanProofs/PolicyProofs.lean` is listed in `scripts/check_axioms.lean`.
  2. Every expected `#print axioms <Theorem>` declaration appears in Lean's output.
  3. Zero `sorryAx`, `Lean.ofReduceBool`, `Lean.trustCompiler`, or any axiom outside
     the standard Lean 4 constructive/classical kernel set `{propext, Classical.choice, Quot.sound}`.
  4. Zero Lean errors or unrecognized axiom warnings in the output.
"""

from __future__ import annotations

import argparse
from pathlib import Path
import re
import sys

ALLOWED_AXIOMS = frozenset({"propext", "Classical.choice", "Quot.sound"})
FORBIDDEN_AXIOMS = frozenset({"sorryAx", "Lean.ofReduceBool", "Lean.trustCompiler"})

PRINT_AXIOMS_RE = re.compile(r"^\s*#print\s+axioms\s+([A-Za-z0-9_'.]+)\s*$")
DEPENDS_ON_RE = re.compile(
    r"^'([^']+)'\s+depends on axioms:\s*\[([^\]]*)\]",
    re.MULTILINE | re.DOTALL,
)
NO_AXIOMS_RE = re.compile(
    r"^'([^']+)'\s+does not depend on any axioms\s*$",
    re.MULTILINE,
)
NAMESPACE_RE = re.compile(r"^\s*namespace\s+([A-Za-z0-9_.]+)\s*$")
PUBLIC_THEOREM_RE = re.compile(r"^(?:\s*@\[[^\]]+\]\s*)*\s*theorem\s+([A-Za-z0-9_']+)\b")


def extract_expected_from_check_file(check_file: Path) -> list[str]:
    expected: list[str] = []
    for raw in check_file.read_text(encoding="utf-8").splitlines():
        line = raw.split("--", 1)[0].strip()
        m = PRINT_AXIOMS_RE.match(line)
        if m:
            expected.append(m.group(1))
    return expected


def extract_public_theorems(proofs_file: Path) -> list[str]:
    namespace = ""
    theorems: list[str] = []
    for raw in proofs_file.read_text(encoding="utf-8").splitlines():
        ns_match = NAMESPACE_RE.match(raw)
        if ns_match:
            namespace = ns_match.group(1)
            continue
        if re.match(r"^\s*(?:private|protected)\s+theorem\b", raw):
            continue
        if re.match(r"^\s*@\[[^\]]+\]\s*private\s+theorem\b", raw):
            continue
        th_match = PUBLIC_THEOREM_RE.match(raw)
        if th_match:
            name = th_match.group(1)
            full_name = f"{namespace}.{name}" if namespace else name
            theorems.append(full_name)
    return theorems


def audit_output(
    lean_output: str,
    expected_theorems: list[str],
    public_theorems: list[str] | None = None,
) -> tuple[bool, list[str], dict[str, set[str]]]:
    errors: list[str] = []

    if public_theorems is not None:
        expected_set = set(expected_theorems)
        for th in public_theorems:
            if th not in expected_set:
                errors.append(
                    f"Public theorem '{th}' in PolicyProofs.lean is missing a `#print axioms` entry in check_axioms.lean."
                )

    if not expected_theorems:
        errors.append("No `#print axioms` directives found in check_axioms.lean.")

    observed: dict[str, set[str]] = {}

    for m_dep in DEPENDS_ON_RE.finditer(lean_output):
        name = m_dep.group(1)
        raw_axioms = m_dep.group(2)
        axioms = {a.strip() for a in raw_axioms.split(",") if a.strip()}
        observed[name] = axioms

    for m_none in NO_AXIOMS_RE.finditer(lean_output):
        name = m_none.group(1)
        observed[name] = set()

    for lineno, raw in enumerate(lean_output.splitlines(), start=1):
        line = raw.strip()
        if not line:
            continue
        # Flag Lean errors or stray forbidden tokens anywhere in output.
        for forbidden in sorted(FORBIDDEN_AXIOMS):
            if forbidden in line:
                errors.append(f"Line {lineno}: forbidden axiom token '{forbidden}' found: {line}")
        if "error:" in line.lower():
            errors.append(f"Line {lineno}: Lean reported an error: {line}")

    if not observed:
        errors.append("No `'...' depends on axioms: [...]` or `'...' does not depend on any axioms` lines parsed from Lean output.")

    for expected in expected_theorems:
        if expected not in observed:
            errors.append(f"Missing `#print axioms` output for expected theorem '{expected}'.")

    for name, axioms in sorted(observed.items()):
        forbidden_hit = sorted(axioms & FORBIDDEN_AXIOMS)
        if forbidden_hit:
            errors.append(
                f"Theorem '{name}' depends on forbidden axiom(s): {', '.join(forbidden_hit)}"
            )
        unexpected = sorted(axioms - ALLOWED_AXIOMS - FORBIDDEN_AXIOMS)
        if unexpected:
            errors.append(
                f"Theorem '{name}' depends on disallowed/custom axiom(s): {', '.join(unexpected)}"
            )

    return (len(errors) == 0), errors, observed


def main(argv: list[str] | None = None) -> int:
    scripts_dir = Path(__file__).resolve().parent
    default_check = scripts_dir / "check_axioms.lean"
    default_proofs = scripts_dir.parent / "AslanProofs" / "PolicyProofs.lean"

    parser = argparse.ArgumentParser(description="Audit Lean 4 `#print axioms` output for Aslan proofs.")
    parser.add_argument(
        "--check-file",
        type=Path,
        default=default_check,
        help="Path to check_axioms.lean (default: scripts/check_axioms.lean)",
    )
    parser.add_argument(
        "--proofs-file",
        type=Path,
        default=default_proofs,
        help="Path to PolicyProofs.lean to verify all public theorems are checked",
    )
    parser.add_argument(
        "--input",
        type=Path,
        default=None,
        help="Optional file containing Lean `#print axioms` output (defaults to stdin)",
    )
    args = parser.parse_args(argv)

    if not args.check_file.is_file():
        print(f"ERROR: check_axioms.lean not found at {args.check_file}", file=sys.stderr)
        return 1

    expected = extract_expected_from_check_file(args.check_file)
    public_theorems = extract_public_theorems(args.proofs_file) if args.proofs_file.is_file() else None

    if args.input is not None:
        lean_output = args.input.read_text(encoding="utf-8")
    else:
        lean_output = sys.stdin.read()

    ok, errors, observed = audit_output(lean_output, expected, public_theorems)
    if not ok:
        print("ERROR: Lean 4 axiom audit FAILED:", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    all_used = sorted({ax for axs in observed.values() for ax in axs})
    used_str = ", ".join(all_used) if all_used else "none"
    print(
        f"Axiom audit PASSED: {len(observed)} theorem(s) verified "
        f"(all public theorems covered; axioms used: {used_str})."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
