**English** | [한국어](READMES/README.ko.md)

<p align="center">
  <a href="https://github.com/nextain/naia-agent/blob/main/LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/badge/code-Apache--2.0-blue" /></a>
  <a href="https://github.com/nextain/naia-agent/blob/main/CONTEXT-LICENSE"><img alt=".agents: CC-BY-SA-4.0" src="https://img.shields.io/badge/.agents-CC--BY--SA--4.0-green" /></a>
  <a href="https://www.naia.land/en"><img alt="Live web app" src="https://img.shields.io/badge/live%20web%20app-www.naia.land%2Fen-2563EB" /></a>
</p>

# naia-agent — Browser Web Worker & CLI/gRPC AI agent runtime

*The shared agent core behind NAIA: it takes a message, recalls long-term
memory, assembles the conversation inside the token budget, calls the LLM,
runs tools, and streams the answer back — in the browser as a Web Worker and
on the desktop/terminal as a headless CLI/gRPC runtime with sub-agent
orchestration.*

It powers both `www.naia.land/app` (browser Web Worker via
`src/main/composition/browser-agent.ts` with WebLLM, cloud, OPFS workspace
tools, and anchored compaction) and terminal/desktop gRPC headless
orchestration.

Give it "fix this bug" and it spawns the right coding agent, watches the
workspace change, runs test/lint/build, and answers with how many files changed
and whether verification passed — numbers, not adjectives.

## What it does

One turn through the runtime:

```text
user input ─(gRPC)→ naia-agent
                       │  1. recall   — pull relevant context from long-term memory (optional)
                       │  2. assemble — fit the conversation into the token budget (compress)
                       │  3. provider — call the LLM, stream text + tool calls
                       │  4. tool-loop— run tools, feed results back to the LLM
                       │  5. save     — store this turn in long-term memory (optional)
                       └─(gRPC stream)→ host renders it on screen
```

The host never needs to know which provider or tools exist. It sends a message;
the agent handles the rest from the settings it loaded at startup (naia-adk).

- **Headless engine + first-class CLI.** [naia-shell](https://github.com/nextain/naia-shell) spawns it behind the UI over gRPC, and you can run the same runtime from your terminal.
- **Sub-agent orchestration.** Spawns and supervises external coding agents — Claude Code, Codex, OpenCode, Antigravity, OpenClaw, Hermes, or any local OpenAI-compatible LLM — as sub-agents: forward their event streams, interrupt cleanly (SIGTERM → grace → SIGKILL), verify the workspace diff, and report honest numbers.
- **Pluggable LLM providers.** Ollama, OpenAI-compatible endpoints, and gateway providers behind one port; live reload swaps models without restarting the app.
- **Long-term memory (WHO).** [naia-memory](https://github.com/nextain/naia-memory) recall/save wired on by default — who the user is and what survived past turns.
- **Knowledge compiler (WHAT).** [naia-kb-compiler](https://github.com/nextain/naia-kb-compiler) compiles materials offline into `kb.json` and serves `skill_knowledge_search` / `ask` tools — what is true in the workspace.
- **Honest reporting.** `WorkspacePort` summarizes the git diff, `VerifierPort` runs test/lint/build (never-throws), and the session ends with files-changed plus verification results and an exit code (`0` pass · `2` verify failed · `3` session failed).

## Runtime modes & roadmap

- **Browser Web Worker (`www.naia.land/app`).** Bundled by the `naia-shell` web build: `startBrowserAgent` wires the turn loop in a Worker, `makeWebLLMProvider` serves on-device WebLLM alongside cloud providers, `makeBrowserReadTools` exposes OPFS workspace reads, with `naia-memory` recall/save and `naia-kb-compiler` knowledge search wired through the same ports.
- **CLI / gRPC headless orchestrator.** Terminal and desktop-shell mode over gRPC supervises external coding agents — Claude Code, Codex, OpenCode, Antigravity, local OpenAI-compatible LLMs — with event-stream forwarding, clean interrupt, workspace-diff verification, and honest numeric reports.
- **Roadmap (`naia-shell = Web + Bridge`).** `naia-agent` converges onto the Codex-based guest agent standard inside browser WASM (`Vivari`) plus `naia-bridge`, so web and desktop share one unified agent core.

## Ecosystem

```text
┌───────────────┐   gRPC    ┌───────────────┐  recall/save  ┌────────────────┐
│  naia-shell   │ ────────▶ │  naia-agent   │ ────────────▶ │  naia-memory   │
│ visual shell  │ ◀──────── │  (this repo)  │ ◀──────────── │ (long-term     │
│ UI·voice·     │  stream   │  brain /      │               │  memory, WHO)  │
│ avatar        │           │  orchestrate  │               └────────────────┘
└───────────────┘           └───┬───────┬───┘               ┌──────────────────┐
                                │       │ search/ask ┌─────▶│ naia-kb-compiler │
                  settings/skills│       └──────────│      │ (knowledge, WHAT)│
                                ▼                    └─────└──────────────────┘
                        ┌───────────────┐
                        │   naia-adk    │
                        │  (workspace:  │
                        │  provider /   │
                        │  model / skill│
                        │  settings SoT)│
                        └───────────────┘
```

| Repo | Responsibility |
|------|---------------|
| [naia-shell](https://github.com/nextain/naia-shell) | The face. Spawns the agent and renders UI, voice, and avatar |
| **naia-agent** (this repo) | The brain. Provider calls, tool loops, conversation assembly, sub-agent supervision |
| [naia-video-avatar](https://github.com/nextain/naia-video-avatar) | The body format. Open `.nva` / `.naia` avatar spec + player |
| [naia-memory](https://github.com/nextain/naia-memory) | Long-term memory (WHO — push). Recalled and saved every turn |
| [naia-kb-compiler](https://github.com/nextain/naia-kb-compiler) | Knowledge (WHAT — pull). Offline-compiled materials + search/ask |
| [naia-adk](https://github.com/nextain/naia-adk) | Provider, model, and skill settings live in the workspace |
| [www.naia.land](https://www.naia.land) | Hosted **AI Avatar & Theme** service, gateway, and live web app |

Memory (push, WHO) and knowledge (pull, WHAT) take separate stores and separate
injection paths — never mixed. See `docs/user-scenarios.md` UC-KNOWLEDGE.

**Coupling = interfaces, not runtime dependencies.** Repos meet only on
published contracts (gRPC proto, config formats); none embeds another's code.
The host need not be naia-shell — anything speaking the same gRPC contract
works.

## Quick start

```bash
pnpm install        # dependencies (see docs/DEVELOPMENT.md for the required sibling layout)
pnpm build          # TypeScript build
pnpm test           # unit, contract, and integration tests (vitest)
```

Run it directly — the agent is a first-class CLI, and spawning it yourself is
the normal standalone path:

```bash
pnpm start                  # stdio entry → prints GRPC_LISTENING <addr> for the host
```

Send it real work (S2 supervisor mode). It spawns a sub-agent, optionally
watches the workspace and verifies, then reports honest numbers:

```bash
pnpm build
# A shell command as a sub-agent (works immediately, no external tools needed):
node bin/naia-agent-run.mjs run "echo hello" --agent shell
#  = pnpm supervise run "echo hello" --agent shell   (same thing)

# Verify after completion (exit 2 when verification fails):
node bin/naia-agent-run.mjs run "pnpm -v" --agent shell --check build="pnpm build" --check test="pnpm test"

# Default Codex core or an external coding agent: --agent codex | opencode
node bin/naia-agent-run.mjs run "fix this bug" --agent codex --watch

node bin/naia-agent-run.mjs --help     # all options (--workdir/--model/--watch/--poll/--check/--json)
```

Account, model, session, and diagnostics flows follow
[docs/naia-agent-cli-manual.md](docs/naia-agent-cli-manual.md). Internals —
capability tracking, sibling layout, loop/benchmark operations, exit-code and
output-channel contracts: [`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md).

## Architecture at a glance

Typical hexagonal (ports & adapters) layout — the domain core never touches
files, network, or gRPC; **ports** (boundary interfaces) plus **adapters**
(implementations) connect it to the world, so transports swap without touching
core logic. Unfamiliar term? See [docs/glossary.md](docs/glossary.md).

```text
ingress   ports/uc1.ts (AgentIngressPort)      ← the gRPC server receives here
   │
processing app/chat-turn-handler.ts            ← recall→assemble→provider→tool-loop→save
   │
egress    AgentEgressPort                       ← emits text/thinking/toolUse/usage/finish

layers: domain (pure contracts) · app (processing) · ports (boundaries) · adapters (gRPC·provider·skill·memory) · composition (wiring)
```

- **Transport is orthogonal**: `adapters/grpc/` (production) and
  `adapters/stdio.ts` (in-process tests) implement the same ingress/egress
  ports.
- Full detail: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

## Development process (contributors)

Contract first + V-model — scenarios, requirements, and tests before code.
Gates P01 (user scenarios) → P05 (done); full table and traceability registry
in [`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md). Every AI tool's entrypoint and
rules: **[`AGENTS.md`](AGENTS.md)**.

## License

- **Source code**: Apache License 2.0 — [`LICENSE`](LICENSE).
- **AI context** (`.agents/` · `.users/` · `AGENTS.md`): CC-BY-SA 4.0 — [`CONTEXT-LICENSE`](CONTEXT-LICENSE). Context changes in forks stay under the same license with attribution, so the open-source contribution structure and AI collaboration principles propagate to every fork.

Contributing, conduct, and security: [`.github/`](.github/).

## Links

- **naia-shell** (visual shell) — [github.com/nextain/naia-shell](https://github.com/nextain/naia-shell)
- **naia-video-avatar** (open avatar format + player) — [github.com/nextain/naia-video-avatar](https://github.com/nextain/naia-video-avatar)
- **naia-memory** (long-term memory) — [github.com/nextain/naia-memory](https://github.com/nextain/naia-memory)
- **naia-kb-compiler** (knowledge compiler) — [github.com/nextain/naia-kb-compiler](https://github.com/nextain/naia-kb-compiler)
- **naia-adk** (workspace) — [github.com/nextain/naia-adk](https://github.com/nextain/naia-adk)
- **Naia live web app** — [www.naia.land](https://www.naia.land)
- **Nextain** — [nextain.io](https://nextain.io)
