// adapters/anchored-browser-compaction — 브라우저(Web Worker) 전용 순수 ES/Web 앵커 압축 어댑터.
// Node 내장 모듈(fs/path/crypto 등) 및 외부 패키지 의존 0.
// 한·영 복합 대화에서 최신값 우선(latest-value-wins)으로 구조화 앵커를 추출하고,
// 결정 번복 시 구값(supersededValues) 재유입 차단·원복 지원·세션 격리·연속 압축 상태 영속을 제공한다.
import type { ChatMessage } from "../domain/chat.js";
import type { CompactionPort, CompactionRequest, CompactionResult, HandoffBlob } from "../ports/compaction.js";

export interface AnchoredHandoffSections {
  readonly goal: string;
  readonly decisions: readonly string[];
  readonly constraints: readonly string[];
  readonly filesModified: readonly string[];
  readonly numbersAndDates: readonly string[];
  readonly openItems: readonly string[];
  readonly supersededValues: readonly string[];
}

export interface AnchoredCompactionState {
  readonly version: 1;
  readonly sessionId?: string;
  readonly sections: AnchoredHandoffSections;
  readonly baseSections?: AnchoredHandoffSections;
  readonly lastRecap: string;
  readonly lastHandoff?: HandoffBlob;
  readonly compactedCount: number;
  readonly baseCompactedCount?: number;
  readonly headOriginSig?: string;
  readonly lastHeadLength?: number;
  readonly lastHeadEndSig?: string;
  readonly tailSigs?: readonly string[];
  readonly overrideMap?: Readonly<Record<string, string>>;
  readonly updatedAt: number;
}

export interface AnchoredBrowserCompactionOptions {
  /** 연속 압축 시 이전 상태를 복원하는 선택 콜백(동기/비동기 모두 허용, 실패 시 best-effort 무시). */
  readonly loadState?: () => AnchoredCompactionState | undefined | Promise<AnchoredCompactionState | undefined>;
  /** 연속 압축 상태를 직렬화/영속하는 선택 콜백(예: OPFS, 실패 시 best-effort 무시). */
  readonly saveState?: (state: AnchoredCompactionState) => void | Promise<void>;
  /** recap 헤더 접두사(기본: "[Anchored handoff"). */
  readonly headerLabel?: string;
  /** saveState 최대 대기 시간(ms, 기본 250). 초과 또는 signal abort 시 즉시 압축 결과 반환. */
  readonly saveStateTimeoutMs?: number;
  /** loadState 최대 대기 시간(ms, 기본 500). */
  readonly loadStateTimeoutMs?: number;
}

const DEFAULT_HEADER_LABEL = "[Anchored handoff";
const DEFAULT_SAVE_STATE_TIMEOUT_MS = 250;
const DEFAULT_LOAD_STATE_TIMEOUT_MS = 500;
const DEFAULT_SESSION_KEY = "__default__";

// 한국어 조사("budget.hwpx를", "docs/curriculum-v2.md로") 및 괄호("(work/proposal.md)")와 결합된 파일 경로를
// 조사/괄호 없이 순수 경로만 추출한다.
const FILE_PATH_RE =
  /(?<![\w./-])([\w./-]+\.(?:md|ts|tsx|js|jsx|mjs|cjs|json|hwpx|hwp|xlsx|xls|csv|pdf|pptx|docx|txt|yaml|yml|toml|xml|sql|sh|py|html|css))(?![\w./-])/gi;
const URL_RE = /https?:\/\/[^\s)`'"<>]+/g;

// 한·영 결정 번복/값 교체 구문 패턴(구값 -> 신값)
const OVERRIDE_PAIR_PATTERNS: readonly RegExp[] = [
  // 파일 경로 "A 대신 B"
  /([\w./-]+\.[a-z]{1,6})\s*대신\s*([\w./-]+\.[a-z]{1,6})/gi,
  // 날짜/시각 "YYYY-MM-DD HH:MM에서 YYYY-MM-DD HH:MM로"
  /(\d{4}-\d{2}-\d{2}(?:\s+\d{2}:\d{2})?)\s*에서\s*(\d{4}-\d{2}-\d{2}(?:\s+\d{2}:\d{2})?)\s*(?:으?로)/g,
  // 금액/수치 "12,500,000원에서 14,800,000원으로", "45명에서 60명으로"
  /(\d[\d,]*(?:\.\d+)?(?:원|명|시간|회차|%|페이지|pt)?)\s*에서\s*(\d[\d,]*(?:\.\d+)?(?:원|명|시간|회차|%|페이지|pt)?)\s*(?:으?로)/g,
  // 일반 어구 "A에서 B(으)로" — 조사(은/는/을/를) 또는 구두점 뒤부터 캡처
  /(?:(?:^|[:：,]\s*|(?:은|는|을|를)\s+))([A-Za-z0-9가-힣][\w가-힣./-]*(?:\s+[A-Za-z0-9가-힣][\w가-힣./-]*){0,2})\s*에서\s*([A-Za-z0-9가-힣][\w가-힣./-]*(?:\s+[A-Za-z0-9가-힣][\w가-힣./-]*){0,2})\s*(?:으?로)/g,
  // 화살표 표기 "A -> B" / "A → B"
  /([A-Za-z0-9가-힣][\w가-힣.,/-]*)\s*(?:->|→)\s*([A-Za-z0-9가-힣][\w가-힣.,/-]*)/g,
  // 영문 "instead of A, (use) B"
  /instead of\s+([A-Za-z0-9][\w./-]*)\s*,?\s*(?:use\s+)?([A-Za-z0-9][\w./-]*)/gi,
];

const DECISION_CUE_RE =
  /(?:결정|확정|번복|변경|수정|정정|최종|전환|채택|decided|confirmed|changed|updated|revised|override|relocating)/i;
const REVERT_CUE_RE =
  /(?:취소|원복|복원|다시|되돌|revert|cancel|restore|back to)/i;
const CONSTRAINT_CUE_RE =
  /(?:제약|금지|유지|필수|반드시|이내|고정|통일|원칙|allergy|important:|must|never|prefer)/i;
const OPEN_ITEM_CUE_RE =
  /(?:남은 작업|오픈 이슈|미결|확인 필요|검토 필요|TODO|open item|pending|follow[- ]?up)/i;
const NUMBER_DATE_RE =
  /(?:\d{4}-\d{2}-\d{2}(?:\s+\d{2}:\d{2})?|\d[\d,]*(?:\.\d+)?\s*(?:원|명|시간|회차|%|페이지|pt)|(?:January|February|March|April|May|June|July|August|September|October|November|December)-\d{1,2}|\b(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b)/i;
const FACT_CUE_RE =
  /(?:name is|born in|deadline is|prefer|drive a|standup is|play the|relocating|allergy|예산|강사비|정원|마감일|검토일|회차|만족도|장소|저장소|실습|배포)/i;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function tokenLeftBoundary(val: string): string {
  return /^[가-힣]/.test(val)
    ? "(?<![0-9A-Za-z_.,/가-힣-])"
    : "(?<![0-9A-Za-z_.,/-])";
}

const TOKEN_RIGHT_BOUNDARY = "(?![0-9A-Za-z_/-]|[.,][0-9A-Za-z])";

function buildTokenBoundaryRegex(val: string, flags = "g"): RegExp {
  return new RegExp(`${tokenLeftBoundary(val)}${escapeRegExp(val)}${TOKEN_RIGHT_BOUNDARY}`, flags);
}

function truncateText(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function splitClauses(text: string): string[] {
  return text
    .split(/(?:\n|(?<=[.!?])\s+|,\s*(?=[가-힣A-Za-z])|하고\s+|이며\s+|이고\s+)/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function cleanOverrideClause(clause: string, oldVal: string, newVal: string): string {
  const left = tokenLeftBoundary(oldVal);
  let cleaned = clause
    .replace(
      new RegExp(`${left}${escapeRegExp(oldVal)}\\s*(?:에서|대신|->|→)\\s*${escapeRegExp(newVal)}`, "g"),
      newVal,
    )
    .replace(new RegExp(`instead of\\s+${escapeRegExp(oldVal)}${TOKEN_RIGHT_BOUNDARY}\\s*,?\\s*`, "gi"), "")
    .replace(buildTokenBoundaryRegex(oldVal, "g"), "")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!buildTokenBoundaryRegex(newVal, "").test(cleaned)) {
    cleaned = `${cleaned} ${newVal}`.trim();
  }
  return cleaned;
}

function scrubSuperseded(text: string, superseded: ReadonlySet<string>): string {
  let result = text;
  const sorted = [...superseded].sort((a, b) => b.length - a.length);
  for (const oldVal of sorted) {
    if (oldVal.length < 2) continue;
    const tokenRe = buildTokenBoundaryRegex(oldVal, "g");
    if (tokenRe.test(result)) {
      const left = tokenLeftBoundary(oldVal);
      result = result
        .replace(new RegExp(`${left}${escapeRegExp(oldVal)}\\s*(?:에서|대신|->|→)\\s*`, "g"), "")
        .replace(buildTokenBoundaryRegex(oldVal, "g"), "")
        .replace(/\s{2,}/g, " ")
        .trim();
    }
  }
  return result;
}

function containsSuperseded(text: string, superseded: ReadonlySet<string>): boolean {
  for (const oldVal of superseded) {
    if (oldVal.length >= 2 && buildTokenBoundaryRegex(oldVal, "").test(text)) {
      return true;
    }
  }
  return false;
}

function collectDownstreamValues(start: string, replacedBy: ReadonlyMap<string, string>): string[] {
  const out: string[] = [];
  const visited = new Set<string>([start]);
  let cur = replacedBy.get(start);
  while (cur && !visited.has(cur)) {
    visited.add(cur);
    out.push(cur);
    cur = replacedBy.get(cur);
  }
  return out;
}

interface DetailedExtraction {
  readonly sections: AnchoredHandoffSections;
  readonly overrideMap: Readonly<Record<string, string>>;
}

function extractAnchoredHandoffDetailed(
  messages: readonly Pick<ChatMessage, "role" | "content">[],
  priorSuperseded?: ReadonlySet<string>,
  priorOverrideMap?: Readonly<Record<string, string>>,
): DetailedExtraction {
  const superseded = new Set<string>(priorSuperseded ?? []);
  const replacedBy = new Map<string, string>(Object.entries(priorOverrideMap ?? {}));
  const overridePairs: Array<{ oldVal: string; newVal: string }> = [];

  // Pass 1: 시간순 명시적 번복/교체 및 원복(re-assertion) 탐지 (latest-value-wins)
  for (const msg of messages) {
    if (msg.role === "assistant") continue;
    const clauses = splitClauses(msg.content);
    for (const clause of clauses) {
      const supersededInClause = new Set<string>();
      for (const re of OVERRIDE_PAIR_PATTERNS) {
        re.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = re.exec(clause)) !== null) {
          const oldVal = match[1]?.trim();
          const newVal = match[2]?.trim();
          if (oldVal && newVal && oldVal !== newVal && oldVal.length >= 2 && newVal.length >= 2) {
            superseded.add(oldVal);
            superseded.delete(newVal);
            supersededInClause.add(oldVal);
            replacedBy.set(oldVal, newVal);
            overridePairs.push({ oldVal, newVal });
          }
        }
      }

      // 원복(revert) 감지: 이전에 superseded된 값이 후속 결정/취소 발화에서 재확정되면
      // 해당 값을 superseded에서 해제하고 중간 대체값을 superseded로 전환한다.
      if (superseded.size > 0 && (DECISION_CUE_RE.test(clause) || REVERT_CUE_RE.test(clause))) {
        for (const candidate of [...superseded]) {
          if (supersededInClause.has(candidate)) continue;
          if (candidate.length >= 2 && buildTokenBoundaryRegex(candidate, "").test(clause)) {
            superseded.delete(candidate);
            const downstream = collectDownstreamValues(candidate, replacedBy);
            for (const intermediate of downstream) {
              superseded.add(intermediate);
              replacedBy.set(intermediate, candidate);
            }
            replacedBy.delete(candidate);
          }
        }
      }
    }
  }

  // Pass 2: 구조화 섹션 추출 (최종 superseded 구값 차단)
  const firstUser = messages.find((m) => m.role === "user");
  const goal = firstUser ? scrubSuperseded(truncateText(firstUser.content, 240), superseded) : "";

  const files = new Set<string>();
  const decisions: string[] = [];
  const constraints: string[] = [];
  const numbersAndDates: string[] = [];
  const openItems: string[] = [];

  const seenDecisions = new Set<string>();
  const seenConstraints = new Set<string>();
  const seenNumbers = new Set<string>();
  const seenOpen = new Set<string>();

  for (const msg of messages) {
    // 파일 경로 및 URL은 모든 role(user/tool/assistant)에서 추출
    for (const match of msg.content.matchAll(FILE_PATH_RE)) {
      const p = match[1]?.trim();
      if (p && !superseded.has(p)) files.add(p);
    }
    for (const match of msg.content.matchAll(URL_RE)) {
      const u = match[0].trim();
      if (u && !superseded.has(u)) files.add(u);
    }

    // 결정·제약·수치·오픈 이슈는 user/system 발화를 권위 소스로 삼는다
    if (msg.role !== "user" && msg.role !== "system") continue;

    const msgIsOpenItemList =
      /^\s*(?:남은 작업|오픈 이슈|미결|TODO|open items?)(?=\s|[(:\-]|$)/i.test(msg.content);
    const clauses = splitClauses(msg.content);
    for (const rawClause of clauses) {
      let clause = rawClause;
      let isActiveOverrideClause = false;
      for (const pair of overridePairs) {
        if (
          superseded.has(pair.oldVal) &&
          !superseded.has(pair.newVal) &&
          buildTokenBoundaryRegex(pair.oldVal, "").test(clause) &&
          buildTokenBoundaryRegex(pair.newVal, "").test(clause)
        ) {
          clause = cleanOverrideClause(clause, pair.oldVal, pair.newVal);
          isActiveOverrideClause = true;
        }
      }

      if (!isActiveOverrideClause && containsSuperseded(clause, superseded)) {
        continue;
      }
      clause = scrubSuperseded(clause, superseded);
      if (clause.length === 0) continue;

      const compactClause = truncateText(clause, 180);

      if (msgIsOpenItemList || OPEN_ITEM_CUE_RE.test(clause)) {
        if (!seenOpen.has(compactClause)) {
          seenOpen.add(compactClause);
          openItems.push(compactClause);
        }
        continue;
      }

      if (CONSTRAINT_CUE_RE.test(clause)) {
        if (!seenConstraints.has(compactClause)) {
          seenConstraints.add(compactClause);
          constraints.push(compactClause);
        }
        continue;
      }

      if (DECISION_CUE_RE.test(clause) || REVERT_CUE_RE.test(clause) || isActiveOverrideClause) {
        if (!seenDecisions.has(compactClause)) {
          seenDecisions.add(compactClause);
          decisions.push(compactClause);
        }
        if (NUMBER_DATE_RE.test(clause) && !seenNumbers.has(compactClause)) {
          seenNumbers.add(compactClause);
          numbersAndDates.push(compactClause);
        }
        continue;
      }

      if (NUMBER_DATE_RE.test(clause) || FACT_CUE_RE.test(clause)) {
        if (!seenNumbers.has(compactClause)) {
          seenNumbers.add(compactClause);
          numbersAndDates.push(compactClause);
        }
      }
    }
  }

  return {
    sections: {
      goal,
      decisions,
      constraints,
      filesModified: [...files],
      numbersAndDates,
      openItems,
      supersededValues: [...superseded],
    },
    overrideMap: Object.fromEntries(replacedBy.entries()),
  };
}

export function extractAnchoredHandoff(
  messages: readonly Pick<ChatMessage, "role" | "content">[],
  priorSuperseded?: ReadonlySet<string>,
): AnchoredHandoffSections {
  return extractAnchoredHandoffDetailed(messages, priorSuperseded).sections;
}

function mergeList(
  prev: readonly string[],
  next: readonly string[],
  superseded: ReadonlySet<string>,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of prev) {
    if (containsSuperseded(item, superseded)) continue;
    const cleaned = scrubSuperseded(item, superseded);
    if (cleaned.length > 0 && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  for (const item of next) {
    if (containsSuperseded(item, superseded)) continue;
    const cleaned = scrubSuperseded(item, superseded);
    if (cleaned.length > 0 && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out;
}

function mergeSections(
  prev: AnchoredHandoffSections | undefined,
  next: AnchoredHandoffSections,
): AnchoredHandoffSections {
  if (!prev) return next;

  const superseded = new Set<string>(next.supersededValues);
  const prevGoal = prev.goal ? scrubSuperseded(prev.goal, superseded) : "";
  const goal = prevGoal.length > 0 ? prevGoal : next.goal;

  const files = new Set<string>();
  for (const f of prev.filesModified) {
    if (!superseded.has(f)) files.add(f);
  }
  for (const f of next.filesModified) {
    if (!superseded.has(f)) files.add(f);
  }

  return {
    goal,
    decisions: mergeList(prev.decisions, next.decisions, superseded),
    constraints: mergeList(prev.constraints, next.constraints, superseded),
    filesModified: [...files],
    numbersAndDates: mergeList(prev.numbersAndDates, next.numbersAndDates, superseded),
    openItems: mergeList(prev.openItems, next.openItems, superseded),
    supersededValues: [...superseded],
  };
}

export function formatAnchoredHandoff(
  sections: AnchoredHandoffSections,
  compactedCount: number,
  keepTail: number,
  headerLabel = DEFAULT_HEADER_LABEL,
): string {
  const blocks: string[] = [
    `${headerLabel} — ${compactedCount} earlier messages compacted; ${keepTail} tail messages kept]`,
  ];

  if (sections.goal.length > 0) {
    blocks.push(`## goal\n${sections.goal}`);
  }
  if (sections.decisions.length > 0) {
    blocks.push(`## decisions\n${sections.decisions.map((d) => `- ${d}`).join("\n")}`);
  }
  if (sections.constraints.length > 0) {
    blocks.push(`## constraints\n${sections.constraints.map((c) => `- ${c}`).join("\n")}`);
  }
  if (sections.filesModified.length > 0) {
    blocks.push(`## files_modified\n${sections.filesModified.map((f) => `- \`${f}\``).join("\n")}`);
  }
  if (sections.numbersAndDates.length > 0) {
    blocks.push(`## numbers_and_dates\n${sections.numbersAndDates.map((n) => `- ${n}`).join("\n")}`);
  }
  if (sections.openItems.length > 0) {
    blocks.push(`## open_items\n${sections.openItems.map((o) => `- ${o}`).join("\n")}`);
  }

  return blocks.join("\n\n");
}

function fitToTokenBudget(recap: string, targetTokens: number): string {
  if (!Number.isFinite(targetTokens) || targetTokens <= 0) return recap;
  const maxChars = Math.max(200, Math.floor(targetTokens * 4));
  if (recap.length <= maxChars) return recap;
  return `${recap.slice(0, maxChars - 1).trimEnd()}…`;
}

function messageSignature(msg: Pick<ChatMessage, "role" | "content">): string {
  return `${msg.role}\0${msg.content.length}\0${msg.content.slice(0, 160)}`;
}

function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

interface BoundedResult<T> {
  readonly settled: boolean;
  readonly value: T | undefined;
}

async function awaitBoundedResult<T>(
  fn: () => T | Promise<T>,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<BoundedResult<T>> {
  if (signal?.aborted) {
    return { settled: false, value: undefined };
  }
  let raw: T | Promise<T>;
  try {
    raw = fn();
  } catch {
    return { settled: true, value: undefined };
  }
  if (!isPromiseLike<T>(raw)) {
    return { settled: true, value: raw };
  }
  const safePromise: Promise<BoundedResult<T>> = Promise.resolve(raw).then(
    (value) => ({ settled: true, value }),
    () => ({ settled: true, value: undefined }),
  );
  if (signal?.aborted) {
    return { settled: false, value: undefined };
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const raceList: Array<Promise<BoundedResult<T>>> = [safePromise];

  if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
    raceList.push(
      new Promise<BoundedResult<T>>((resolve) => {
        timer = setTimeout(() => resolve({ settled: false, value: undefined }), timeoutMs);
      }),
    );
  }
  if (signal) {
    raceList.push(
      new Promise<BoundedResult<T>>((resolve) => {
        onAbort = () => resolve({ settled: false, value: undefined });
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    );
  }

  try {
    return await Promise.race(raceList);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

function isContiguousTailPrefix(
  messages: readonly Pick<ChatMessage, "role" | "content">[],
  headLength: number,
  prevTailSigs: readonly string[] | undefined,
): boolean {
  if (!prevTailSigs || prevTailSigs.length === 0 || headLength <= 0) {
    return false;
  }
  if (messages.length < prevTailSigs.length) {
    return false;
  }
  for (let i = 0; i < prevTailSigs.length; i++) {
    if (messageSignature(messages[i]!) !== prevTailSigs[i]) {
      return false;
    }
  }
  return true;
}

/**
 * 브라우저 워커 호환 결정론적 앵커 압축 어댑터 생성.
 * 외부 LLM 호출 0건, Node 내장 모듈 0건, latest-value-wins + superseded 구값 차단 + 세션 격리.
 */
export function makeAnchoredBrowserCompaction(opts?: AnchoredBrowserCompactionOptions): CompactionPort {
  const headerLabel = opts?.headerLabel ?? DEFAULT_HEADER_LABEL;
  const saveTimeoutMs = opts?.saveStateTimeoutMs ?? DEFAULT_SAVE_STATE_TIMEOUT_MS;
  const loadTimeoutMs = opts?.loadStateTimeoutMs ?? DEFAULT_LOAD_STATE_TIMEOUT_MS;

  const stateBySession = new Map<string, AnchoredCompactionState>();
  const pendingExternalSessions = new Set<string>();
  let externalLoaded = false;
  let opChain: Promise<void> = Promise.resolve();

  function serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = opChain.then(fn, fn);
    opChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async function resolvePrevState(
    sessionKey: string,
    explicitSessionId: string | undefined,
    signal?: AbortSignal,
  ): Promise<{ state: AnchoredCompactionState | undefined; fromExternal: boolean }> {
    const cached = stateBySession.get(sessionKey);
    if (cached) {
      const fromExternal = pendingExternalSessions.delete(sessionKey);
      return { state: cached, fromExternal };
    }
    if (externalLoaded || !opts?.loadState) {
      return { state: undefined, fromExternal: false };
    }
    const { settled, value: loaded } = await awaitBoundedResult(
      () => opts.loadState!(),
      signal,
      loadTimeoutMs,
    );
    if (settled) {
      externalLoaded = true;
    }
    if (loaded && loaded.version === 1 && loaded.sections) {
      if (explicitSessionId && loaded.sessionId && loaded.sessionId !== explicitSessionId) {
        if (!stateBySession.has(loaded.sessionId)) {
          stateBySession.set(loaded.sessionId, loaded);
          pendingExternalSessions.add(loaded.sessionId);
        }
        return { state: undefined, fromExternal: false };
      }
      stateBySession.set(sessionKey, loaded);
      return { state: loaded, fromExternal: true };
    }
    return { state: undefined, fromExternal: false };
  }

  async function persistStateBestEffort(
    sessionKey: string,
    state: AnchoredCompactionState,
    signal?: AbortSignal,
  ): Promise<void> {
    pendingExternalSessions.delete(sessionKey);
    stateBySession.set(sessionKey, state);
    if (!opts?.saveState) return;
    await awaitBoundedResult(() => opts.saveState!(state), signal, saveTimeoutMs);
  }

  return {
    compact(req: CompactionRequest): Promise<CompactionResult> {
      return serialize(async () => {
        if (req.signal?.aborted) {
          return { recap: "", droppedCount: 0 };
        }
        const keepTail = Math.max(0, Math.floor(req.keepTail));
        const headEnd = req.messages.length - keepTail;
        if (headEnd <= 0) {
          return { recap: "", droppedCount: 0 };
        }

        const head = req.messages.slice(0, headEnd);
        const tail = req.messages.slice(headEnd);
        const sessionKey = req.sessionId ?? DEFAULT_SESSION_KEY;

        const { state: prevState, fromExternal } = await resolvePrevState(
          sessionKey,
          req.sessionId,
          req.signal,
        );
        if (req.signal?.aborted) {
          return { recap: "", droppedCount: 0 };
        }

        const headOriginSig = messageSignature(head[0]!);
        const lastHeadEndSig = messageSignature(head[head.length - 1]!);
        const tailSigs = tail.map(messageSignature);

        const isPrefixResendOrGrowth =
          prevState !== undefined && prevState.headOriginSig === headOriginSig;
        const isRollingContinuation =
          prevState !== undefined &&
          !isPrefixResendOrGrowth &&
          (fromExternal || isContiguousTailPrefix(req.messages, head.length, prevState.tailSigs));

        let baseSections: AnchoredHandoffSections | undefined;
        let baseCompactedCount = 0;
        let priorSuperseded: ReadonlySet<string> | undefined;
        let priorOverrideMap: Readonly<Record<string, string>> | undefined;

        if (isPrefixResendOrGrowth) {
          // 동일 대화의 전체 이력 재전송 또는 턴 증가: head가 원점부터 포함하므로 중복 카운트 방지
          baseSections = prevState.baseSections;
          baseCompactedCount = prevState.baseCompactedCount ?? 0;
          priorSuperseded = baseSections ? new Set(baseSections.supersededValues) : undefined;
          priorOverrideMap = baseSections ? prevState.overrideMap : undefined;
        } else if (isRollingContinuation) {
          // 이전 head가 드롭되고 직전 tail 또는 영속 상태에서 이어지는 연속 압축
          baseSections = prevState.sections;
          baseCompactedCount = prevState.compactedCount;
          priorSuperseded = new Set(prevState.sections.supersededValues);
          priorOverrideMap = prevState.overrideMap;
        }
        // 그 외(무관한 새 대화): prevState 무시하고 깨끗이 초기화하여 교차 대화 누출 차단

        const extracted = extractAnchoredHandoffDetailed(head, priorSuperseded, priorOverrideMap);
        const merged = mergeSections(baseSections, extracted.sections);

        const totalCompacted = baseCompactedCount + head.length;
        const rawRecap = formatAnchoredHandoff(merged, totalCompacted, keepTail, headerLabel);
        const recap = fitToTokenBudget(rawRecap, req.targetTokens);

        const nextState: AnchoredCompactionState = {
          version: 1,
          ...(req.sessionId ? { sessionId: req.sessionId } : {}),
          sections: merged,
          ...(baseSections ? { baseSections } : {}),
          lastRecap: recap,
          ...(prevState?.lastHandoff && (isPrefixResendOrGrowth || isRollingContinuation)
            ? { lastHandoff: prevState.lastHandoff }
            : {}),
          compactedCount: totalCompacted,
          baseCompactedCount,
          headOriginSig,
          lastHeadLength: head.length,
          lastHeadEndSig,
          tailSigs,
          overrideMap: extracted.overrideMap,
          updatedAt: Date.now(),
        };
        await persistStateBestEffort(sessionKey, nextState, req.signal);

        return { recap, droppedCount: head.length };
      });
    },

    attachHandoff(blob: HandoffBlob): Promise<void> {
      return serialize(async () => {
        const sessionKey = blob.sessionId || DEFAULT_SESSION_KEY;
        const { state: prevState } = await resolvePrevState(sessionKey, blob.sessionId);
        const baseSections: AnchoredHandoffSections = prevState?.sections ?? {
          goal: "",
          decisions: [],
          constraints: [],
          filesModified: [],
          numbersAndDates: [],
          openItems: [],
          supersededValues: [],
        };
        const nextState: AnchoredCompactionState = {
          version: 1,
          sessionId: blob.sessionId,
          sections: baseSections,
          ...(prevState?.baseSections ? { baseSections: prevState.baseSections } : {}),
          lastRecap: prevState?.lastRecap ?? blob.recap,
          lastHandoff: blob,
          compactedCount: prevState?.compactedCount ?? 0,
          ...(prevState?.baseCompactedCount !== undefined ? { baseCompactedCount: prevState.baseCompactedCount } : {}),
          ...(prevState?.headOriginSig ? { headOriginSig: prevState.headOriginSig } : {}),
          ...(prevState?.lastHeadLength !== undefined ? { lastHeadLength: prevState.lastHeadLength } : {}),
          ...(prevState?.lastHeadEndSig ? { lastHeadEndSig: prevState.lastHeadEndSig } : {}),
          ...(prevState?.tailSigs ? { tailSigs: prevState.tailSigs } : {}),
          ...(prevState?.overrideMap ? { overrideMap: prevState.overrideMap } : {}),
          updatedAt: Date.now(),
        };
        await persistStateBestEffort(sessionKey, nextState);
      });
    },
  };
}
