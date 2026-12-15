#!/usr/bin/env bash
# launch-paper.sh — DEDICATED paper-only launch path (EM-OPS-003 §3).
#
# This is the ONLY authorized way to start paper operations. It is disjoint
# from the general fleet by construction:
#   - It reads the PAPER fleet list that sits NEXT TO THIS SCRIPT
#     (paper-fleet.list, derived from the script's own location — the same
#     BASH_SOURCE derivation daemon-lock.sh uses for the repo root), never
#     the general daemons.list, and never from the caller's environment.
#   - Its fleet verdicts run through manifest_check_paper (the checker's
#     `--profile paper`): evaluatePaperLaunch authorizes ONLY manifest
#     entries explicitly marked paperOps:true and refuses every other
#     service class (external-read-only, messaging-command,
#     restricted-execution, disabled-suppressed, unclassified). The paper
#     profile is selected HERE, explicitly — never through an environment
#     variable, which every general path ignores (R1 §2).
#   - Before starting a paper service it writes a FRESH paper-launch-auth
#     artifact that the worker's revalidation requires — again not an env
#     var.
#   - It SANITIZES its own environment before spawning: live-execution
#     credentials/flags (signer keys, the VOOI order-placement token,
#     AUTO_EXECUTE) are removed so no live execution capability is obtainable
#     through the paper launch path, even if present in the caller's shell.
#     The runner additionally re-scrubs its runtime env after config loading
#     and constructs its VOOI client token-free (R1 §2).
#   - Duplicate-worker protection reuses the daemon infrastructure
#     (daemon_ensure_running lifetime flock + pid files). Restart recovery
#     and dedup of signal/accounting events are handled inside the paper
#     service (deterministic event IDs + opportunityHistory + atomic state).
#
# Restrictions preserved: this launcher starts ONLY the paper service. It
# never touches kHYPE suppression, EI-S008, research samplers, or any
# restricted-execution service. Paper operations are not part of the general
# fresh-start profile.
#
# Usage: bash scripts-explore/launch-paper.sh [--stop]
#   --stop  stop the paper service via daemonctl.sh stop (targeted, no pkill).
# Env: PAPER_LAUNCH_GATE_ONLY=1 runs the sanitizer + paper-profile gate
#   verdicts ONLY (no worker spawn) — a launch-plan/CI preview mode that
#   exercises the real boundary without starting anything.

set -u

_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/lib" && pwd)"
# shellcheck source=lib/daemon-lock.sh
source "$_LIB_DIR/daemon-lock.sh"
# shellcheck source=lib/manifest-gate.sh
source "$_LIB_DIR/manifest-gate.sh"

# The paper fleet list ALWAYS comes from this script's own directory — the
# caller's environment cannot repoint it (EDGE_DAEMON_LIST is ignored here).
PAPER_FLEET_LIST="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/paper-fleet.list"

# ─── Env sanitizer (EM-OPS-003 §3) ────────────────────────────────────
# Live-execution credentials/flags are removed from the child environment:
# the paper launch path must not be able to obtain order-placement tokens,
# signer keys, or auto-execute flags. The paper service needs NO secrets
# (read-only public market-data endpoints; the manifest entry requires no env).
PAPER_LIVE_ENV_VARS=(
  AGENT_HYPE_PRIVKEY      # HyperCore signer key (executor-evm, euler-lending-executor)
  AGENT_EVM_PRIVATE_KEY   # HyperEVM signer key
  PUMPAPI_PRIVATE_KEY     # Solana signer key
  SOLANA_PRIVATE_KEY      # Solana signer key (alt name)
  POLYMARKET_WALLET_PK    # Polymarket wallet signing key (R2 §4 — unused by paper, never carried)
  VOOI_API_TOKEN          # authorizes placeArbitrageOrder / cancelArbitrageOrder / createBot
  AUTO_EXECUTE            # funding-combined-runner live-execution flag
  DRY_RUN                 # execution-mode flag: must be absent, not merely true
  EDGE_EXECUTION_AUTH     # execution authorization scope material
  PAPER_FILLS_ENABLED     # fills-arming switch (R2 §3): inert in current code (hard-disabled), scrubbed as defense in depth
)
paper_sanitize_env() {
  local v
  for v in "${PAPER_LIVE_ENV_VARS[@]}"; do
    if [ -n "${!v:-}" ]; then
      echo "[paper-launch] sanitized live-execution env: unset $v"
      unset "$v"
    fi
  done
  # Defensive pattern sweep: any remaining *PRIVATE_KEY* / *PRIVKEY* /
  # *MNEMONIC* variable is stripped too (new wallet vars cannot leak in).
  for v in $(env | sed -n 's/^\([A-Za-z_][A-Za-z0-9_]*\)=.*/\1/p' | grep -Ei 'PRIVATE_KEY|PRIVKEY|MNEMONIC' || true); do
    echo "[paper-launch] sanitized live-execution env: unset $v"
    unset "$v"
  done
}

# ─── Main ─────────────────────────────────────────────────────────────
if [ "${1:-}" = "--stop" ]; then
  CTL="$EDGE_ENGINE_ROOT/scripts-explore/daemonctl.sh"
  while IFS= read -r entry; do
    entry="${entry%%#*}"; [ -z "${entry//[[:space:]]/}" ] && continue
    name="${entry%%:*}"
    echo "[paper-launch] stopping $name"
    bash "$CTL" stop "$name" || true
  done < "$PAPER_FLEET_LIST"
  exit 0
fi

echo "[paper-launch] dedicated paper-only launch path"
echo "[paper-launch] paper fleet list: $PAPER_FLEET_LIST"
echo "[paper-launch] paper profile is selected HERE only — not via any environment variable"
paper_sanitize_env
GATE_ONLY="${PAPER_LAUNCH_GATE_ONLY:-}"

started=0
refused=0
while IFS= read -r entry; do
  entry="${entry%%#*}"
  [ -z "${entry//[[:space:]]/}" ] && continue
  name="${entry%%:*}"
  rest="${entry#*:}"
  script="${rest%%:*}"
  arg="${rest#*:}"
  [ "$arg" = "$rest" ] && arg=""

  # Paper-profile gate: only paperOps-marked entries pass. The paper profile
  # is selected HERE (manifest_check_paper) — never via the environment; a
  # refused entry aborts the paper launch (fail-closed — no partial fleet).
  verdict="$(manifest_check_paper "$name" "$script" ${arg:+"$arg"})" || {
    echo "$verdict"
    echo "REFUSED: $name — the paper launch path authorizes ONLY paperOps-marked manifest entries; paper launch aborted"
    refused=$((refused + 1))
    continue
  }

  if [ "$GATE_ONLY" = "1" ]; then
    echo "GATE-ONLY verdict: $name $script ${arg:+(arg: $arg)} → $verdict"
    started=$((started + 1))
    continue
  fi

  # Fresh paper-auth artifact for THIS service — the worker's revalidation
  # accepts the paper profile ONLY on this artifact (never via env).
  mkdir -p "$EDGE_RUN_DIR"
  AUTH="$EDGE_RUN_DIR/paper-launch-auth.${name}.json"
  printf '{"service":"%s","launcherPid":%s,"ts":"%s"}\n' "$name" "$$" "$(date -Iseconds)" > "$AUTH"

  if daemon_ensure_running "$name" "$script" ${arg:+"$arg"}; then
    echo "RUNNING: $name (paper-only path; pid $(daemon_recorded_pid "$name" 2>/dev/null || echo '?'))"
    started=$((started + 1))
  else
    echo "ERROR: $name worker did not claim ownership in time"
    exit 1
  fi
done < "$PAPER_FLEET_LIST"

if [ "$refused" -gt 0 ]; then
  echo "[paper-launch] $refused paper fleet entry(ies) REFUSED — nothing unverified was started"
  exit 1
fi
if [ "$GATE_ONLY" = "1" ]; then
  echo "[paper-launch] gate-only preview: $started paper fleet entry(ies) authorized (nothing started)"
  exit 0
fi
echo "[paper-launch] paper operations started: $started service(s)"
