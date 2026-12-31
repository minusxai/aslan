#!/usr/bin/env bash
set -euo pipefail

# Repeatable end-to-end verification for Aslan:
#   1. Rust workspace unit tests + `aslan` CLI binary build
#   2. Charon + Aeneas Rust -> Lean 4 translation drift check + SHA-256 manifest
#   3. Lean 4 proof compilation (`lake build`) + strict `#print axioms` audit
#   4. TypeScript `@aslan/consumer` build + `@aslan/consumer` and Notes tests
#   5. Chrome extension unit & generic checks
#   6. Cross-language Rust CLI <-> TypeScript Consumer E2E test

MODE="check"
for arg in "$@"; do
  case "$arg" in
    --check) MODE="check" ;;
    --regen) MODE="regen" ;;
    -h|--help)
      echo "Usage: bash packages/scripts/verify.sh [--check|--regen]"
      exit 0
      ;;
    *) echo "Unknown flag: $arg" >&2; exit 2 ;;
  esac
done

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
CORE_DIR="$ROOT/packages/core"
PROOFS_DIR="$ROOT/packages/proofs"

export PATH="${AENEAS_BIN_DIR:+$AENEAS_BIN_DIR:}$HOME/.cargo/bin:$HOME/.elan/bin:$HOME/.local/bin:$PATH"

for tool in cargo charon aeneas lake python3 pnpm node; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "ERROR: required tool '$tool' not found on PATH." >&2
    exit 1
  fi
done

echo "==> [1/6] Running Rust workspace tests & building aslan binary..."
env -C "$CORE_DIR" cargo test --workspace
env -C "$CORE_DIR" cargo build --bin aslan
env -C "$ROOT" node packages/scripts/test-demo.mjs packages/core/target/debug/aslan
env -C "$ROOT" node packages/scripts/test-native-threads.mjs packages/core/target/debug/aslan

echo "==> [2/6] Checking Charon + Aeneas Lean 4 translation..."
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
mkdir -p "$TMP_DIR/lean"
llbc="$TMP_DIR/policy_kernel.llbc"
env -C "$CORE_DIR" charon cargo --preset=aeneas --dest-file "$llbc" -- --package policy-kernel
aeneas -backend lean -dest "$TMP_DIR/lean" "$llbc"
rm -f "$llbc"

if [ "$MODE" = "regen" ]; then
  cp "$TMP_DIR/lean/PolicyKernel.lean" "$PROOFS_DIR/AslanProofs/PolicyKernel.lean"
  python3 "$PROOFS_DIR/scripts/check_kernel_sync.py" --write
else
  if ! diff -u "$PROOFS_DIR/AslanProofs/PolicyKernel.lean" "$TMP_DIR/lean/PolicyKernel.lean"; then
    echo "ERROR: PolicyKernel.lean drifted from policy-kernel/src/lib.rs. Run verify.sh --regen." >&2
    exit 1
  fi
  python3 "$PROOFS_DIR/scripts/check_kernel_sync.py" --check
fi

echo "==> [3/6] Compiling Lean 4 proofs & auditing #print axioms..."
env -C "$PROOFS_DIR" lake build
AXIOM_OUT="$(env -C "$PROOFS_DIR" lake env lean scripts/check_axioms.lean 2>&1)"
echo "$AXIOM_OUT"
printf '%s\n' "$AXIOM_OUT" | python3 "$PROOFS_DIR/scripts/audit_axioms.py"

echo "==> [4/6] Building @aslan/consumer & running TypeScript consumer tests..."
env -C "$ROOT" pnpm --filter @aslan/consumer build
env -C "$ROOT" pnpm -r test

echo "==> [5/6] Running Chrome extension unit & generic checks..."
env -C "$ROOT" node --test apps/extension/test/extension.test.mjs

echo "==> [6/6] Running cross-language Rust CLI <-> TypeScript Consumer E2E tests..."
env -C "$ROOT" node packages/scripts/e2e-cli-consumer.mjs

echo "ALL CHECKS PASSED."
