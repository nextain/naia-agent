# naia-agent Development Guide

Internal capability tracking and operator details moved out of the main
`README.md`. Nothing deleted — the main README introduces the product; this
file keeps the maintenance state. Contributor entrypoint order: `README.md` →
`AGENTS.md` → this file.

## Capability and maintenance status

> Below is **maintenance status tracking**. If you are new, skim only the ✅
> rows. Status symbols: ✅ implemented on main with contract tests passing and
> the entrypoint wired · ✅ CLI runnable today as a standalone `naia-agent`
> command (core + composition + contract tests + e2e done; the naia-shell gRPC
> host wiring labeled ② follows the naia-shell workspace work) · 🔜 dormant
> (adapters and contract tests exist but the entrypoint is unwired — by design
> the environment belongs to the shell sidecar or an external store) · 🔜
> partial (designed, some code exists, integration in progress).

| Capability | Notes | Status |
|---|---|:---:|
| Chat pipeline | provider call → wire stream (text · thinking · usage). Multi-provider: ollama, OpenAI-compatible, gateway | ✅ |
| Tool execution loop | `toolUse` → run → thread results → final answer. Multi-round | ✅ |
| Agent-local skills | github · obsidian · memo · weather (openmeteo) · MCP bridge · composite · approval gates (tier ask) · notify (slack/discord/google_chat) · adk-skills (SKILL.md) — entrypoints wired | ✅ |
| cron (scheduled) skill | schedule/list/cancel adapters + contract tests exist. **Entrypoint unwired (dormant)** — **agent-owned** (the agent injects the scheduler itself) + wired when the shell notify path trigger lands. Ownership decided: agent (skill-role GAP-1) | 🔜 dormant |
| Provider origin and credentials | naia-settings/keychain-based provider and key selection, live reload (model swap without app restart), keys in OS keychain (never stored in plain text) | ✅ |
| Diagnostics RPC | provider/connection/status rich health over gRPC | ✅ |
| Browser skill | cmd whitelist + injected CLI adapters (navigate/click/fill) + contract tests exist. **Entrypoint unwired (dormant)** — **host-dependent**: CLI host = plain spawn opening an external browser (`xdg-open`/`start`); desktop (naia-shell) = shell-owned sidecar. Ownership decided (skill-role GAP-2) | 🔜 dormant |
| BGM and proactive speech | Plain YouTube BGM skill adapters are still dormant entrypoints. Opt-in `personal_radio_dj` profile plays through the narrow shell BGM port, and `exhibition_intro` starts with the designated KB intro. Contract-test scope vs real Tauri verification scope is separated in `docs/requirements.md` | ✅ profile slice / 🔜 general skill |
| Conversation token-budget guard | Assembles the conversation inside the provider context budget (newest first, oldest **dropped**, tool rounds atomic, systemPrompt kept). Information-preserving compaction (summarization) is naia-memory's job — delegation to the agent is in progress (agent#3) | ✅ (guard) |
| Long-term memory and RAG integration | `@nextain/naia-memory` recall/save wired — entrypoint default-on (`NAIA_AGENT_MEMORY=off` disables). FR-MEM-1~11 contract tests pass (`docs/requirements.md`). Real backend maturity (remote/qdrant/embedding quality) is naia-memory's responsibility | ✅ |
| Sub-agent orchestration | External coding agents (pi · opencode-cli + roster, claude-code/codex/gemini declared) spawned and supervised via `SubAgentPort` — event stream forward + interrupt (SIGTERM → grace → SIGKILL). Supervisor watches one job. **Runnable as a standalone CLI (`naia-agent run`)** — naia-shell gRPC host wiring follows (②) | ✅ CLI |
| Honest reporting (workspace+verify) | `WorkspacePort` (git change summary) + `VerifierPort` (test/lint/build runner, never-throws) → verified numbers + exit code after session end (0/2/3). Standalone CLI (↑) | ✅ CLI |
| Reference host | **Standalone CLI host** (✅ `bin/naia-agent-run.mjs`, S2 supervisor mode) · naia-shell agent spawn/stdio entry integration (✅) · naia-shell gRPC orchestration wiring (②, after naia-shell workspace work) · messenger bots | 🔜 partial |

Rules: ✅ = implemented on main + contract tests passing + entrypoint
(`scripts/builds/agent-stdio-entry.mjs`) wired for the host to call. ✅ CLI =
runnable today with the standalone CLI ("Quick start › standalone CLI" in the
main README). Accurate tracking: `docs/progress/` (V-model registry) and
`docs/requirements.md`.

## Sibling layout (required for `pnpm install`)

`package.json` references the two repos next to this one by local path:

```jsonc
"@naia/kb-compiler":    "file:../../naia-kb-compiler",
"@nextain/naia-memory": "file:../../naia-memory"
```

This reflects the maintainer folder layout (the agent lives under `dev/`), so
set the shape below up **once** and `pnpm install` passes. **If either repo is
missing, `pnpm install` itself fails** — at runtime the KB compiler is optional
(knowledge tools just drop out), but **dependency resolution always happens
regardless of runtime flags**.

```bash
mkdir naia-stack && cd naia-stack
git clone https://github.com/nextain/naia-memory.git
git clone https://github.com/nextain/naia-kb-compiler.git
git clone https://github.com/nextain/naia-agent.git dev/naia-agent
# Resulting layout:
#   naia-stack/
#   ├── naia-memory/          ← file:../../naia-memory points here
#   ├── naia-kb-compiler/     ← file:../../naia-kb-compiler points here
#   └── dev/naia-agent/       ← run pnpm install here
cd dev/naia-agent
```

In other layouts (e.g. an ADK workspace with repos side by side under
`projects/`), `file:../../` misses. Expose both repos at the expected location
with junctions/symlinks (Windows example):

```powershell
# <ws>/projects/naia-agent has file:../../ pointing at <ws>/
cmd /c mklink /J "<ws>\naia-memory"      "<ws>\projects\naia-memory"
cmd /c mklink /J "<ws>\naia-kb-compiler" "<ws>\projects\naia-kb-compiler"
```

Build order: `naia-kb-compiler` → `naia-memory` → `naia-agent` (the first two
must produce `dist/` first).

## Direct launch (host-spawned path)

```bash
pnpm start                  # = node scripts/builds/agent-stdio-entry.mjs
                            # prints `GRPC_LISTENING <addr>` on stdout → host connects
```

The entrypoint loads `dist/main/composition/index.js` (build output — run
`pnpm build` first). Once up, the agent loads naia-adk settings via the host's
`SetWorkspace(adkPath)` to configure provider/model, and serves the `Chat`
(server-stream).

## Standalone orchestration loop (Pi continuous loop)

The built-in Pi path for persistently managing multiple coding issues is
`naia-agent loop --help`. This path never installs, calls, or falls back to
OpenCode; it reserves call counts, USD, and input/output tokens in SQLite
before paid calls so restarts never repeat uncounted paid calls. Discord
ingress and naia-shell display are follow-up adapter scope.

```bash
cp examples/pi-continuous-loop.config.example.json /private/path/loop.json
# After editing absolute paths and limits:
naia-agent loop serve --config /private/path/loop.json
# Or one-shot:
naia-agent loop start --config /private/path/loop.json \
  --request examples/pi-continuous-loop.request.example.json
naia-agent loop list --config /private/path/loop.json
naia-agent loop budget --config /private/path/loop.json
```

To minimize Codex subscription burn, use
`examples/codex-luna-azure-team.config.example.json`: one moderator slot is
pinned to `gpt-5.6-luna` and the remaining model sessions go through the Naia
Gateway (Azure).

`serve` keeps the process alive and attaches stdin NDJSON requests
(`{ "id": "...", "command": "list" }`) to the same session manager. `start`,
`answer`, and `cancel` schedule work and wake the background pump so several
issues overlap in one control session.

DeepSeek V4 Flash/Pro and all other registered Naia models can use Pi tools
and take explorer/tester/reviewer and writing implementer roles. `--no-tools`
applies only when the user explicitly requests a tool-free run. Example
estimated-USD limits are operating caps from a fixed Azure rate card and
gateway markup — never a measured cost claim without a versioned Gateway
receipt.

Cost comparison contracts are pinned in
`benchmark/orchestration/pi-cost-comparison.json`. Before real calls, build pins
and derived contracts from an external HMAC key and the exact price-version ID
confirmed on the Naia gateway:

```bash
NAIA_BENCHMARK_JOURNAL_KEY='<32-byte or longer external key>' \
node benchmark/prepare-pi-cost-pins.mjs \
  --git /usr/bin/git \
  --price-version deepseek-v4-flash=<gateway-price-version-id> \
  --price-version grok-4.3=<gateway-price-version-id> \
  --output-pins /private/pi-cost-pins.json \
  --output-contract /private/pi-cost-contract.json
```

The prepare step makes no paid calls and binds the full pins SHA-256 into the
derived contract as `pinsDigest`. Only `pinsDigest` may differ from the canon.
Then run with both files:

```bash
NAIA_PI_COST_CONFIRM=1 NAIA_API_KEY='<key>' NAIA_BENCHMARK_JOURNAL_KEY='<same-key>' \
node benchmark/run-pi-cost-comparison-live.mjs \
  --contract /private/pi-cost-contract.json --pins /private/pi-cost-pins.json \
  --confirm-paid-comparison --output /private/pi-cost-result.json
NAIA_BENCHMARK_JOURNAL_KEY='<same-key>' node benchmark/analyze-pi-cost-comparison.mjs \
  --contract /private/pi-cost-contract.json --pins /private/pi-cost-pins.json \
  --evidence /private/pi-cost-result.json
```

A savings verdict requires the same task, same role-attempt structure,
checkpoint resume, and determinism checks all passing, with every real tool-loop
call bound to a real customer billing receipt with gateway request ID and price
version. Evidence-free runs return `unavailable` with zero paid calls — Pi
estimates and time-window log deltas never count as cost-efficiency proof. Both
the per-run hash-chained receipt journal and the shared SQLite gateway ledger
(full request set and settlement totals) are evidence, so omissions are
detectable. All evidence verifies against the external HMAC key and the
pre-pinned key ID; missing keys, price versions, or credentials stop the run
before any paid call. This pins a fixed internal comparison against
after-the-fact tampering — but gateway responses carry no server signatures
today, so never overclaim it as third-party audit proof.

## Exit codes and output channels

**Exit codes**: `0` session success + verification pass · `2` verification
failed · `3` session failed/interrupted · `64` argument error (`--help` is `0`).
Uninstalled sub-agents (e.g. `--agent claude-code`) end honestly as unsupported
(session failure = 3). `package.json` `bin` also exposes the `naia-agent`
command (`pnpm link` or install, then `naia-agent run ...`).

**Output channels**: `stdout` is **machine output only** — with `--json`, one
report line (always valid JSON, pipe-safe). Sub-agent raw output (stdout +
stderr merged transcript), progress events, and the human report all go to
`stderr`, so `... --json 2>/dev/null | jq` never breaks. `--watch` deltas are
measured against the work-start baseline (pre-dirty files excluded) and sampled
per poll interval (fast jobs may show no changes → prefer `--check`).

## Development process (V-model, contract-first)

Contract first + V-model — scenarios, requirements, and tests before code:

| Gate | Artifact |
|------|----------|
| P01 user scenarios | `docs/user-scenarios.md` UC |
| P02 test scenarios | Test Coverage Map mapping |
| P03 requirements | `docs/requirements.md` FR/NFR |
| P04 integration tests | `src/test/*.contract.test.ts` |
| P05 done | requirement status → Done |

Traceability registry (requirement → UC → feature → test, orphan 0):
`docs/progress/01.requirements` through `05.features-tests`.
Every AI tool's entrypoint and rules: **[`AGENTS.md`](../AGENTS.md)**.

## Project structure

```text
naia-agent/
├── AGENTS.md / CLAUDE.md / GEMINI.md / OPENCODE.md / CODEX.md   # AI entrypoints (charter) — AGENTS.md is SoT, the rest are auto mirrors
├── .agents/        # AI context (rules · status · hooks) — edited by humans
│   └── context/    #   agents-rules.json (rules SoT) · process-status.json (progress) · module-manifest.json (file-level contract anchors)
├── .users/         # human-readable markdown mirror of .agents/
├── src/
│   ├── main/       # main source — domain / app / ports / adapters / composition
│   └── test/       # contract · integration · unit tests
├── scripts/        # enforce-root-structure.sh (structure gate) · sync-harness-mirrors.sh (mirror sync) etc.
└── docs/           # ARCHITECTURE · requirements · user-scenarios · progress (V-model registry)
```

New root files or directories must be registered in `agents-rules.json`
(F12/F13) first. If unregistered,
`scripts/enforce-root-structure.sh --fix` **deletes** them. `READMES/` is a
registered root directory; the Korean translation lives at
`READMES/README.ko.md` (a root-level `README.ko.md` is NOT registered and
would be removed by `--fix`).
