[English](../README.md) | **한국어**

> 참고: 이 파일이 한국어 정본 미러입니다. 영어 원문은 [README.md](../README.md)입니다.

<p align="center">
  <a href="https://github.com/nextain/naia-agent/blob/main/LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/badge/code-Apache--2.0-blue" /></a>
  <a href="https://github.com/nextain/naia-agent/blob/main/CONTEXT-LICENSE"><img alt=".agents: CC-BY-SA-4.0" src="https://img.shields.io/badge/.agents-CC--BY--SA--4.0-green" /></a>
  <a href="https://www.naia.land/ko"><img alt="라이브 웹 앱" src="https://img.shields.io/badge/live%20web%20app-www.naia.land%2Fko-2563EB" /></a>
</p>

# naia-agent — 브라우저 Web Worker & CLI/gRPC AI 에이전트 런타임

*NAIA의 공용 에이전트 코어입니다. 메시지를 받으면 장기 기억을 떠올리고, 토큰
예산 안에 대화를 조립하고, LLM을 호출하고, 도구를 실행한 뒤 답을 스트리밍으로
돌려줍니다. 브라우저에서는 Web Worker로, 데스크톱/터미널에서는 헤드리스
CLI/gRPC 런타임과 서브에이전트 오케스트레이션으로 동작합니다.*

`www.naia.land/app`(브라우저 Web Worker, `src/main/composition/browser-agent.ts`
기반 WebLLM·클라우드·OPFS 작업 공간 도구·앵커드 압축)와 터미널/데스크톱 gRPC
헤드리스 오케스트레이션을 함께 지원합니다.

"이 버그 고쳐줘"를 주면 맞는 코딩 에이전트를 띄우고, 작업 공간 변경을 지켜보다
test/lint/build를 돌린 뒤, 파일 몇 개가 바뀌고 검증이 통과했는지 숫자로 답합니다.

## 하는 일

런타임을 거치는 한 턴:

```text
사용자 입력 ─(gRPC)→ naia-agent
                       │  1. recall   — 장기 기억에서 관련 맥락 회수 (선택)
                       │  2. assemble — 토큰 예산 안에 대화 조립 (압축)
                       │  3. provider — LLM 호출, 텍스트·도구 호출 스트림
                       │  4. tool-loop— 도구 실행 → 결과를 다시 LLM에 전달
                       │  5. save     — 이번 턴을 장기 기억에 저장 (선택)
                       └─(gRPC 스트림)→ 호스트가 화면에 표시
```

호스트는 provider가 무엇인지, 도구가 무엇인지 몰라도 됩니다. 메시지만 보내면,
에이전트가 시작할 때 읽은 설정(naia-adk)대로 나머지를 처리합니다.

- **헤드리스 엔진 + 일급 CLI.** [naia-shell](https://github.com/nextain/naia-shell)이 UI 뒤에서 gRPC로 띄우고, 같은 런타임을 터미널에서 직접 실행할 수도 있습니다.
- **서브에이전트 오케스트레이션.** 외부 코딩 에이전트 — Claude Code, Codex, OpenCode, Antigravity, OpenClaw, Hermes, 로컬 OpenAI 호환 LLM 무엇이든 — 를 서브에이전트로 띄워 감독합니다. 이벤트 스트림 전달, 깨끗한 중단(SIGTERM → 유예 → SIGKILL), 작업 공간 diff 검증, 정직한 숫자 보고까지.
- **갈아끼우는 LLM provider.** Ollama, OpenAI 호환 엔드포인트, 게이트웨이 provider를 하나의 포트 뒤에. 앱 재시작 없이 모델을 바꿔 끼웁니다.
- **장기 기억 (WHO).** [naia-memory](https://github.com/nextain/naia-memory) recall/save가 기본 켜짐 — 사용자가 누구인지, 지난 턴에서 무엇이 남았는지.
- **지식 컴파일러 (WHAT).** [naia-kb-compiler](https://github.com/nextain/naia-kb-compiler)가 자료를 오프라인으로 `kb.json`에 컴파일하고 `skill_knowledge_search` / `ask` 도구로 제공 — 작업 공간에서 무엇이 사실인지.
- **정직한 보고.** `WorkspacePort`가 git diff를 요약하고, `VerifierPort`가 test/lint/build를 실행(never-throws)한 뒤, 바뀐 파일 수와 검증 결과, 종료 코드(`0` 통과 · `2` 검증 실패 · `3` 세션 실패)로 세션을 닫습니다.

## 실행 모드와 로드맵

- **브라우저 Web Worker (`www.naia.land/app`).** `naia-shell` 웹 빌드가 번들합니다. `startBrowserAgent`가 Worker 안에서 턴 루프를 연결하고, `makeWebLLMProvider`가 온디바이스 WebLLM과 클라우드 provider를 함께 제공하고, `makeBrowserReadTools`가 OPFS 작업 공간 읽기를 노출합니다. `naia-memory` 회수/저장과 `naia-kb-compiler` 지식 검색도 같은 포트로 연결됩니다.
- **CLI / gRPC 헤드리스 오케스트레이터.** 터미널·데스크톱 셸 모드로 gRPC 너머 외부 코딩 에이전트 — Claude Code, Codex, OpenCode, Antigravity, 로컬 OpenAI 호환 LLM — 를 감독합니다. 이벤트 스트림 전달, 깨끗한 중단, 작업 공간 diff 검증, 숫자로 된 정직한 보고까지.
- **로드맵 (`naia-shell = 웹 + 브리지`).** `naia-agent`는 브라우저 WASM(`Vivari`) 안 Codex 기반 게스트 에이전트 표준 + `naia-bridge`로 수렴합니다. 웹과 데스크톱이 하나의 통합 에이전트 코어를 공유합니다.

## 생태계

```text
┌───────────────┐   gRPC    ┌───────────────┐  recall/save  ┌────────────────┐
│  naia-shell   │ ────────▶ │  naia-agent   │ ────────────▶ │  naia-memory   │
│  비주얼 셸     │ ◀──────── │  (이 레포)     │ ◀──────────── │  (장기 기억,    │
│  UI·음성·      │  스트림   │  뇌 / 관제     │               │   WHO)         │
│  아바타        │           │               │               └────────────────┘
└───────────────┘           └───┬───────┬───┘               ┌──────────────────┐
                                │       │ search/ask ┌────▶│ naia-kb-compiler │
                  설정·스킬      │       └──────────│      │ (지식, WHAT)     │
                                ▼                    └─────└──────────────────┘
                        ┌───────────────┐
                        │   naia-adk    │
                        │  (작업 공간:   │
                        │   provider /  │
                        │   모델 / 스킬  │
                        │   설정 SoT)    │
                        └───────────────┘
```

| 레포 | 책임 |
|------|------|
| [naia-shell](https://github.com/nextain/naia-shell) | 얼굴. 에이전트를 띄우고 UI·음성·아바타를 그림 |
| **naia-agent** (이 레포) | 뇌. provider 호출, 도구 루프, 대화 조립, 서브에이전트 감독 |
| [naia-video-avatar](https://github.com/nextain/naia-video-avatar) | 몸의 포맷. 공개 `.nva` / `.naia` 아바타 스펙 + 플레이어 |
| [naia-memory](https://github.com/nextain/naia-memory) | 장기 기억 (WHO — push). 매 턴 회수·저장 |
| [naia-kb-compiler](https://github.com/nextain/naia-kb-compiler) | 지식 (WHAT — pull). 오프라인 컴파일 자료 + 검색/질의 |
| [naia-adk](https://github.com/nextain/naia-adk) | provider·모델·스킬 설정이 사는 작업 공간 |
| [www.naia.land](https://www.naia.land) | 호스티드 **AI 아바타 & 테마** 서비스, 게이트웨이, 라이브 웹 앱 |

기억(push, WHO)과 지식(pull, WHAT)은 저장소도 주입 경로도 분리 — 섞지
않습니다. `docs/user-scenarios.md` UC-KNOWLEDGE 참고.

**결합은 공개 계약으로만 일어납니다.** 레포들은 gRPC proto와 설정 포맷으로
맞물리고 서로의 코드를 임베드하지 않습니다. 호스트가 꼭 naia-shell일 필요도
없습니다. 같은 gRPC 계약을 말하는 호스트면 됩니다.

## 빠른 시작

```bash
pnpm install        # 의존성 (형제 레포 배치 — docs/DEVELOPMENT.md 참고)
pnpm build          # TypeScript 빌드
pnpm test           # 단위·계약·통합 테스트 (vitest)
```

직접 실행 — 에이전트는 일급 CLI라 직접 띄우는 것이 정상 독립 경로입니다.

```bash
pnpm start                  # stdio 진입점 → 호스트용으로 GRPC_LISTENING <addr> 출력
```

실제 일을 시킵니다 (S2 슈퍼바이저 모드). 서브에이전트를 띄우고, 필요하면 작업
공간을 지켜보고 검증한 뒤, 정직한 숫자로 보고합니다.

```bash
pnpm build
# 셸 명령을 서브에이전트로 (즉시 사용 가능, 외부 도구 불필요):
node bin/naia-agent-run.mjs run "echo hello" --agent shell
#  = pnpm supervise run "echo hello" --agent shell   (동일)

# 완료 뒤 검증 (검증 실패 시 exit 2):
node bin/naia-agent-run.mjs run "pnpm -v" --agent shell --check build="pnpm build" --check test="pnpm test"

# 기본 Codex 코어 또는 외부 코딩 에이전트로: --agent codex | opencode
node bin/naia-agent-run.mjs run "이 버그 고쳐줘" --agent codex --watch

node bin/naia-agent-run.mjs --help     # 전체 옵션 (--workdir/--model/--watch/--poll/--check/--json)
```

계정·모델·세션·진단 흐름은
[docs/naia-agent-cli-manual.md](../docs/naia-agent-cli-manual.md) 참고. 내부
사정 — 역량 추적, 형제 배치, loop/벤치마크 운영, 종료 코드·출력 채널 계약:
[`docs/DEVELOPMENT.md`](../docs/DEVELOPMENT.md).

## 아키텍처 한눈에

전형적인 헥사고날(ports & adapters) 구조 — 도메인 코어는 파일·네트워크·gRPC를
모릅니다. **포트**(경계 인터페이스)와 **어댑터**(구현)로 바깥과 이어져 전송
방식을 갈아껴도 핵심 로직은 그대로입니다. 낯선 용어는
[docs/glossary.md](../docs/glossary.md) 참고.

```text
입력층  ports/uc1.ts (AgentIngressPort)      ← gRPC 서버가 여기로 수신
   │
처리   app/chat-turn-handler.ts             ← recall→assemble→provider→tool-loop→save
   │
출력층  AgentEgressPort                       ← text/thinking/toolUse/usage/finish emit

레이어: domain(순수 계약) · app(처리) · ports(경계) · adapters(gRPC·provider·skill·memory) · composition(배선)
```

- **transport 직교**: `adapters/grpc/`(운영)와 `adapters/stdio.ts`(인프로세스 테스트)가 같은 Ingress/Egress 포트를 구현합니다.
- 전체 설명: [`docs/ARCHITECTURE.md`](../docs/ARCHITECTURE.md).

## 개발 프로세스 (기여자용)

계약 우선 + V모델 — 코드 한 줄 전에 시나리오·요구사항·테스트가 먼저. P01(사용자
시나리오) → P05(완료) 게이트와 추적성 레지스트리는
[`docs/DEVELOPMENT.md`](../docs/DEVELOPMENT.md) 참고. 모든 AI 도구의 진입점과
규칙: **[`AGENTS.md`](../AGENTS.md)**.

## 라이선스

- **소스 코드**: Apache License 2.0 — [`LICENSE`](../LICENSE).
- **AI 컨텍스트** (`.agents/` · `.users/` · `AGENTS.md`): CC-BY-SA 4.0 — [`CONTEXT-LICENSE`](../CONTEXT-LICENSE). 포크의 컨텍스트 변경분도 동일 라이선스로 공유하고 원작자를 명시합니다. 오픈소스 기여 구조와 AI 협업 원칙이 모든 포크에 전파되도록 보호하기 위함입니다.

기여·행동강령·보안: [`.github/`](../.github/).

## 링크

- **naia-shell** (비주얼 셸) — [github.com/nextain/naia-shell](https://github.com/nextain/naia-shell)
- **naia-video-avatar** (공개 아바타 포맷 + 플레이어) — [github.com/nextain/naia-video-avatar](https://github.com/nextain/naia-video-avatar)
- **naia-memory** (장기 기억) — [github.com/nextain/naia-memory](https://github.com/nextain/naia-memory)
- **naia-kb-compiler** (지식 컴파일러) — [github.com/nextain/naia-kb-compiler](https://github.com/nextain/naia-kb-compiler)
- **naia-adk** (작업 공간) — [github.com/nextain/naia-adk](https://github.com/nextain/naia-adk)
- **나이아 라이브 웹 앱** — [www.naia.land](https://www.naia.land)
- **Nextain** — [nextain.io](https://nextain.io)
