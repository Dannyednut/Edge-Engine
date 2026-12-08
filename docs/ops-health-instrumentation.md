# Operational-health instrumentation inventory (EM-OPS-002-R3 §3)

Three separated health dimensions per service. A dimension with no records is
reported **UNINSTRUMENTED** by `ops-health-report` — never presented as
healthy. Nothing here changes any research criterion, threshold or collection
behavior; all recording is observability-only and best-effort (a health-write
failure can never break a scan).

## Dimension definitions

| Dimension | Source of truth | Records |
| --- | --- | --- |
| **Process lifecycle** | `daemon-worker.sh` child exit → `run/<name>.cycles` (one JSON line per worker-child exit) + `run/<name>.restarts` | What the WRAPPER observes: process exits, restarts, crash loops. NOT a work heartbeat. |
| **Work cycle** | Runner itself calls `recordWorkCycle()` at its genuine repeated work boundary (via `lib/ops-health-cycle.ts`) | What the RUNNER observes: completed/failed scan, collect or poll passes while the process stays alive. |
| **Data source** | Runner calls `recordSourceResult()` for a declared source where it knows the result | Direct per-source ok/error with timestamps. Declared-but-unrecorded sources are inferred degraded from cycle failures only, and labeled as such. |

## Per-service inventory

| Service | Process lifecycle | Work cycle | Data sources (direct) |
| --- | --- | --- | --- |
| `khype-timeseries` | instrumented (worker) | **instrumented** — `collectOnce` boundary: fetch-failed / empty-pools / success | `defillama` — direct ok/error |
| `limusd-monitor` | instrumented (worker) | **instrumented** — `collectOnce` boundary: any `readFailures` = failed cycle | `hyperevm-rpc` (rpcSuccess), `defillama` (defillamaSuccess) — direct |
| `all-runner` | instrumented (worker) | **instrumented** — `tick` boundary: one full scan pass; completion = success, throw = failure | **uninstrumented** — 29 independent sub-scanner APIs, each individually fail-soft; per-source freshness deliberately not recorded (would require touching 29 call sites for marginal signal). Reported UNINSTRUMENTED. |
| `command-handler` | instrumented (worker) | **instrumented** — poll-pass boundary (one pass = one cycle, empty or with commands); failed pass recorded, then rethrown so crash/restart semantics are unchanged | n/a — reads local inbox only, no external source |
| `telegram-listener`, `realtime-opp-alerts`, `opp-db`, `hl-funding-alerts`, `risk-dashboard`, `wallet-funding-alert`, `realtime-spread-monitor` | instrumented (worker) | **uninstrumented** — long-running daemons whose internal loop boundaries are not wired; process exit is the only evidence | **uninstrumented** (declared sources inferred from cycle failures only) |
| `khype-cadence-sampler` (EI-S008) | **excluded** — never started or restarted (Principal instruction); no worker, no records | excluded | excluded |
| one-shot CLIs (e.g. `evidence-export`, `ops-health-report`) | instrumented when run via the worker (exit = cycle) | n/a — single-shot work has no repeated boundary | n/a |

## Idempotence (R3 §2)

`ops-health-report` persists per-service line cursors (`ingestion` block of
`data/ops-health.json`) for both `.cycles` and `.restarts`, and an
`eventCursors` block for the runner event log. Only lines beyond the cursor
are folded in, so re-running the report against unchanged files changes no
counter, timestamp or finding. Blank/malformed/partial lines are skipped
safely and never re-read; original event timestamps are preserved verbatim.

## Concurrency (R3-R2 §4)

Four independent runner processes record health. The writer path is
**append-only**: `recordWorkCycle` / `recordSourceResult` /
`recordUnexpectedTermination` append ONE JSON line per event to
`data/ops-health-events/<serviceId>.jsonl` (one `write()` call per event —
line-atomic under concurrency) and never touch the shared state file.
`ops-health-report` is the **single writer** of `data/ops-health.json`: it
folds appended events in idempotently (persisted line cursor) and saves
atomically with a unique tmp name + rename. A lost update between two
concurrent report runs is re-derived from the event log on the next run —
nothing is lost permanently. The deterministic regression is H20 (four
concurrent writer processes + two concurrent report runs → exact counts, no
losses, no duplicates).

## Launch authorization (R3-R2 §2/§3)

The deployed gate's policy evaluator is FIXED (repo tsx +
`service-manifest-check.ts`) — no environment variable can replace, disable
or repoint it; the gate fails closed when the evaluator is missing. Every
launch entry point passes the caller-supplied SCRIPT to the evaluator, which
enforces SCRIPT BINDING: an allowed service ID paired with any script other
than the entry's canonical script is refused (and the verdict names the
owning service when the script belongs to another manifest entry). The
process-integrity tests isolate via a sandbox COPY of scripts-explore whose
evaluator assignment is substituted with a runtime-generated stub (mode 0755,
created in the tmp dir) — nothing allow-all is committed, and the deployed
gate has no override seam.

## CLI

`ops-health-record.ts` shares ONE implementation (`lib/ops-health-cycle.ts`)
with the wired runner call sites — the operator entry point cannot drift from
what runners actually call. Events: `work-cycle`, `data-source`,
`termination` (all appended to the event log; process-lifecycle cycles come
from daemon-worker.sh's `run/<name>.cycles`, not the CLI).
