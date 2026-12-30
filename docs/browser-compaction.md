# Browser Compaction Contract (`naia-agent`)

브라우저 환경(Web Worker 포함)에서 Node 내장 모듈 및 외부 LLM 호출 없이 동작하는 결정론적·최신값 우선 앵커 압축(`CompactionPort`) 계약 문서입니다.

## 1. `startBrowserAgent` 조립 루트 계약

파일: `src/main/composition/browser-agent.ts`

```ts
startBrowserAgent(opts: {
  port: LinePortLike;
  provider?: ProviderPort;
  conversation?: ConversationPort;
  compaction?: CompactionPort;
  compactThresholdTokens?: number;
  compactKeepTail?: number;
  compactTargetTokens?: number;
  personaSource?: PersonaSourcePort;
  workspaceContext?: WorkspaceContextPort;
  toolExecutor?: ToolExecutorPort;
  diag: DiagnosticLog;
}): { stop(): void }
```

- **옵션 패스스루**: `compaction`, `compactThresholdTokens`, `compactKeepTail`, `compactTargetTokens`는 `wireAgentUC1`에 그대로 전달됩니다.
- **무회귀 보장**: `compaction`을 전달하지 않으면 압축 단계가 비활성화되며, `compacted` 이벤트 미발행·전체 메시지 전달 등 기존 동작과 100% 동일하게 동작합니다.
- **압축 실행 흐름**: 대화 토큰이 `compactThresholdTokens`를 초과하면 `compaction.compact()`를 호출하여 `head`를 요약하고, `compacted` 이벤트를 `text` 이전에 발행한 뒤, 요약(`recap`)을 다음 턴의 `systemPrompt`에 주입합니다.
- **공개 re-export**:
  - 팩토리/상태 타입: `makeAnchoredBrowserCompaction`, `AnchoredCompactionState`, `AnchoredBrowserCompactionOptions`, `AnchoredHandoffSections`
  - 포트/계약 타입: `CompactionPort`, `CompactionRequest`, `CompactionResult`, `HandoffBlob`

## 2. `CompactionPort` 및 `CompactionRequest.sessionId` 계약

파일: `src/main/ports/compaction.ts`

```ts
export interface CompactionRequest {
  readonly messages: readonly ChatMessage[];
  readonly keepTail: number;
  readonly targetTokens: number;
  readonly sessionId?: string;
  readonly signal?: AbortSignal;
  readonly authorizeAndDisclose?: SubLlmCallOptions["authorizeAndDisclose"];
  readonly onRoleError?: (error: unknown) => void;
}
```

- **`CompactionRequest.sessionId`**:
  - `chat_request.sessionId`가 존재하면 `chat-turn-handler`가 `CompactionRequest.sessionId`로 전달합니다.
  - 단일 `startBrowserAgent` / `makeAnchoredBrowserCompaction` 인스턴스에서 다중 세션이 번갈아 호출될 때 세션별 압축 상태(`stateBySession`)를 완전히 격리하는 키로 사용됩니다.
  - `sessionId`가 생략된 경우 내부 기본 키(`__default__`)를 사용하되, 아래 3.3절의 연속 접두사 판정으로 무관한 대화 간 오염을 차단합니다.
- **`CompactionResult`**: `{ recap: string; droppedCount: number }`. `droppedCount === 0`이면 압축 미수행을 의미합니다(예: `messages.length <= keepTail` 또는 `signal.aborted`).
- **`HandoffBlob` (`attachHandoff`)**: `recap`, `anchors`, `sessionId` 등을 영속 계층에 기록하는 선택 후크이며, 실패 시에도 턴 처리를 중단시키지 않습니다.

## 3. `makeAnchoredBrowserCompaction` 공개 계약

파일: `src/main/adapters/anchored-browser-compaction.ts`

### 3.1 런타임 경계 및 옵션
- Node 내장 모듈(`fs`, `path`, `crypto` 등) 및 외부 패키지 의존성이 없는 순수 ES/Web 구현으로 브라우저 Web Worker 번들과 호환됩니다.
- 옵션(`AnchoredBrowserCompactionOptions`):
  - `loadState?: () => AnchoredCompactionState | undefined | Promise<AnchoredCompactionState | undefined>`
  - `saveState?: (state: AnchoredCompactionState) => void | Promise<void>`
  - `headerLabel?: string` (기본값: `"[Anchored handoff"`)
  - `saveStateTimeoutMs?: number` (기본값: `250`)
  - `loadStateTimeoutMs?: number` (기본값: `500`)

### 3.2 최신값 우선 추출 및 구값 차단
- 구조화 섹션(`AnchoredHandoffSections`): `goal`, `decisions`, `constraints`, `filesModified`, `numbersAndDates`, `openItems`, `supersededValues`.
- 한국어 조사(`budget.hwpx를`) 및 괄호(`(work/proposal.md)`)가 결합된 파일 경로를 순수 경로로 정규화합니다.
- 결정 번복(`A에서 B로`, `A 대신 B`, `A -> B`, `instead of A, use B`) 탐지 시 구값을 `supersededValues`에 기록하고 토큰 경계 정규식으로 제거하여 구값 재유입(stale)을 차단합니다.
- 원복(revert) 발화에서 이전 값이 재확정되면 해당 값을 복원하고 중간 대체값을 `supersededValues`로 전환합니다.

### 3.3 연속성 판정 및 교차 대화 격리
- **동일 대화 재전송/성장 (`isPrefixResendOrGrowth`)**: `prevState.headOriginSig === headOriginSig`이면 직전 `baseSections`/`baseCompactedCount`를 기준으로 재계산하여 `compactedCount` 과다 누적을 방지합니다.
- **연속 압축 (`isRollingContinuation`)**:
  - 외부 영속(`loadState`)에서 복원된 직후(`fromExternal === true`)이거나,
  - 이전 압축의 `prevState.tailSigs`가 현재 요청 `req.messages`의 **인덱스 0부터 시작하는 연속 접두사 시퀀스(contiguous prefix match)**와 모두 일치할 때만 이전 앵커를 상속합니다.
  - 무세션(`sessionId` 미지정) 환경에서 별개 대화가 중간이나 일부 메시지만 우연히 겹치더라도(`"네"`, `"좋아요"` 등) 이전 대화의 앵커를 상속하지 않고 새 상태로 초기화합니다.

### 3.4 OPFS 영속(`loadState`/`saveState`) 및 직렬화
- **JSON 직렬화 스키마 (`AnchoredCompactionState`)**: `version: 1`, `sessionId?`, `sections`, `baseSections?`, `lastRecap`, `lastHandoff?`, `compactedCount`, `baseCompactedCount?`, `headOriginSig?`, `lastHeadLength?`, `lastHeadEndSig?`, `tailSigs?`, `overrideMap?`, `updatedAt`. OPFS 파일 등 JSON 저장소에 그대로 직렬화/복원할 수 있습니다.
- **호출 직렬화**: 내부 Promise 체인(`opChain`)으로 동시 `compact()` 및 `attachHandoff()` 호출을 순차 실행하여 상태 경합과 앵커 유실을 방지합니다.
- **Best-effort 격리 및 타임아웃/중단**:
  - `loadState`/`saveState`의 동기 예외, 비동기 reject, 타임아웃(`loadStateTimeoutMs`/`saveStateTimeoutMs`), `req.signal` 중단은 압축 자체를 실패시키지 않습니다.
  - `loadState`가 실제 반환하거나 예외를 던진 경우(settled)에만 `externalLoaded = true`로 고정하며, 타임아웃 또는 `signal` 중단으로 미완료된 경우에는 미설정 상태를 유지해 후속 호출에서 재시도할 수 있습니다.
  - `loadState`가 다른 `sessionId`의 상태를 반환한 경우 현재 세션으로 누출하지 않고 해당 `loaded.sessionId` 키에 대기 캐시하여, 이후 해당 세션 호출 시 정상 복원합니다.

## 4. 테스트 목록

### 4.1 `src/test/browser-compaction.contract.test.ts`
- **단위 계약 (`makeAnchoredBrowserCompaction`)**:
  1. 한·영 84턴 대화에서 최신 앵커 24건 100% 보존 + 번복 구값 0건(stale=0) + 한국어 조사 결합 경로 정규화 + p95 `<25ms`
  2. 연속 압축: `loadState`/`saveState` JSON 직렬화 복원 및 후속 번복 시 구값 재유입 차단
  3. `saveState`/`loadState` 동기 throw·비동기 reject 예외 내성 (`compact` 및 `attachHandoff`)
  4. 메시지 수가 `keepTail` 이하일 때 `droppedCount=0` 반환
  5. 동일 인스턴스 내 무관한 두 대화(A→B) 압축 시 교차 누출 0건
  6. 짧은·숫자 구값(`3명→5명`, `10→20`) 토큰 경계 보호 (`13명`, `23명`, `2026-10-13`, `100,000원` 비훼손)
  7. 번복 후 원복(`12,500,000원 → 14,800,000원 → 12,500,000원`) 시 원복값 보존 및 중간값 차단
  8. 동일 `head` 5회 재전송 시 `compactedCount` 과다 누적 방지
  9. `saveState` hang 상태에서 `req.signal` abort 시 지연 없이 결과 반환
  10. 동시 `compact()` 호출 직렬화로 상태 유실 방지
  11. `loadState`가 타 세션(`sess-A`) 상태를 반환할 때 `sess-B` 누출 차단 및 이후 `sess-A` 복원
  12. 사전 중단(`signal.aborted`) 시 `loadState`/`saveState` 미호출 및 `loadState` hang 시 타임아웃 내 완료
  13. 무세션(`sessionId` 미지정) 교차 대화 오염 차단: tail `["네","좋아요"]` 비접두사/부분 겹침 차단 및 연속 접두사 일치 시 정상 상속
  14. `resolvePrevState`: `loadState` 타임아웃 후 다음 호출에서 재시도하여 영속 상태 복원
- **통합 계약 (`startBrowserAgent`)**:
  15. `compaction` 주입 시 예산 압박에서 `compact()` 호출 + `compacted` 이벤트 발행 + 다음 턴 `systemPrompt` 반영
  16. `compaction` 미주입 시 기존 동작 100% 무회귀
  17. 단일 `startBrowserAgent` 인스턴스에서 서로 다른 `sessionId` 간 요약 상태 격리

### 4.2 `src/test/uc-compaction.contract.test.ts`
- `chat-turn-handler`의 `UC-compaction` 오케스트레이션 계약(임계치 미만 무개입, 임계치 초과 시 `compact()` + `compacted` 이벤트 + `systemPrompt` 주입 + `attachHandoff` fire-and-forget, 실패 폴백, `sessionId` 전달).

### 4.3 관련 회귀 테스트
- `src/test/browser-agent.integration.test.ts`
- `src/test/browser-boundary.contract.test.ts`
- `src/test/budgeted-conversation.contract.test.ts`
