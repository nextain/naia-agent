// adapters/anchored-browser-compaction — 브라우저(Web Worker) 전용 순수 ES/Web 앵커 압축 어댑터.
// Node 내장 모듈(fs/path/crypto 등) 및 외부 패키지 의존 0.
// 한·영 복합 대화에서 최신값 우선(latest-value-wins)으로 구조화 앵커를 추출하고,
// 결정 번복 시 구값(supersededValues) 재유입을 차단하며, loadState/saveState로 연속 압축 상태를 영속한다.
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
  readonly sections: AnchoredHandoffSections;
  readonly lastRecap: string;
  readonly lastHandoff?: HandoffBlob;
  readonly compactedCount: number;
  readonly updatedAt: number;
}

export interface AnchoredBrowserCompactionOptions {
  /** 연속 압축 시 이전 상태를 복원하는 선택 콜백(동기/비동기 모두 허용, 실패 시 best-effort 무시). */
  readonly loadState?: () => AnchoredCompactionState | undefined | Promise<AnchoredCompactionState | undefined>;
  /** 연속 압축 상태를 직렬화/영속하는 선택 콜백(예: OPFS, 실패 시 best-effort 무시). */
  readonly saveState?: (state: AnchoredCompactionState) => void | Promise<void>;
  /** recap 헤더 접두사(기본: "[Anchored handoff"). */
  readonly headerLabel?: string;
}

const DEFAULT_HEADER_LABEL = "[Anchored handoff";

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
  let cleaned = clause
    .replace(
      new RegExp(`${escapeRegExp(oldVal)}\\s*(?:에서|대신|->|→)\\s*${escapeRegExp(newVal)}`, "g"),
      newVal,
    )
    .replace(new RegExp(`instead of\\s+${escapeRegExp(oldVal)}\\s*,?\\s*`, "gi"), "")
    .replace(new RegExp(escapeRegExp(oldVal), "g"), "")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!cleaned.includes(newVal)) {
    cleaned = `${cleaned} ${newVal}`.trim();
  }
  return cleaned;
}

function scrubSuperseded(text: string, superseded: ReadonlySet<string>): string {
  let result = text;
  for (const oldVal of superseded) {
    if (oldVal.length >= 2 && result.includes(oldVal)) {
      result = result
        .replace(new RegExp(`${escapeRegExp(oldVal)}\\s*(?:에서|대신|->|→)\\s*`, "g"), "")
        .replace(new RegExp(escapeRegExp(oldVal), "g"), "")
        .replace(/\s{2,}/g, " ")
        .trim();
    }
  }
  return result;
}

function containsSuperseded(text: string, superseded: ReadonlySet<string>): boolean {
  for (const oldVal of superseded) {
    if (oldVal.length >= 2 && text.includes(oldVal)) return true;
  }
  return false;
}

export function extractAnchoredHandoff(
  messages: readonly Pick<ChatMessage, "role" | "content">[],
  priorSuperseded?: ReadonlySet<string>,
): AnchoredHandoffSections {
  const superseded = new Set<string>(priorSuperseded ?? []);
  const overridePairs: Array<{ oldVal: string; newVal: string }> = [];

  // Pass 1: 명시적 번복/교체 쌍 탐지 (latest-value-wins)
  for (const msg of messages) {
    if (msg.role === "assistant") continue;
    const clauses = splitClauses(msg.content);
    for (const clause of clauses) {
      for (const re of OVERRIDE_PAIR_PATTERNS) {
        re.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = re.exec(clause)) !== null) {
          const oldVal = match[1]?.trim();
          const newVal = match[2]?.trim();
          if (oldVal && newVal && oldVal !== newVal && oldVal.length >= 2 && newVal.length >= 2) {
            superseded.add(oldVal);
            superseded.delete(newVal);
            overridePairs.push({ oldVal, newVal });
          }
        }
      }
    }
  }

  // Pass 2: 구조화 섹션 추출 (superseded 구값 차단)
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
      let isOverrideClause = false;
      for (const pair of overridePairs) {
        if (clause.includes(pair.oldVal) && clause.includes(pair.newVal)) {
          clause = cleanOverrideClause(clause, pair.oldVal, pair.newVal);
          isOverrideClause = true;
        }
      }

      if (!isOverrideClause && containsSuperseded(clause, superseded)) {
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

      if (DECISION_CUE_RE.test(clause) || isOverrideClause) {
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
    goal,
    decisions,
    constraints,
    filesModified: [...files],
    numbersAndDates,
    openItems,
    supersededValues: [...superseded],
  };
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

/**
 * 브라우저 워커 호환 결정론적 앵커 압축 어댑터 생성.
 * 외부 LLM 호출 0건, Node 내장 모듈 0건, latest-value-wins + superseded 구값 차단.
 */
export function makeAnchoredBrowserCompaction(opts?: AnchoredBrowserCompactionOptions): CompactionPort {
  const headerLabel = opts?.headerLabel ?? DEFAULT_HEADER_LABEL;
  let cachedState: AnchoredCompactionState | undefined;

  async function resolvePrevState(): Promise<AnchoredCompactionState | undefined> {
    if (cachedState) return cachedState;
    if (!opts?.loadState) return undefined;
    try {
      const loaded = await opts.loadState();
      if (loaded && loaded.version === 1 && loaded.sections) {
        cachedState = loaded;
        return loaded;
      }
    } catch {
      // best-effort: loadState 실패 시 빈 상태에서 시작
    }
    return undefined;
  }

  async function persistStateBestEffort(state: AnchoredCompactionState): Promise<void> {
    cachedState = state;
    if (!opts?.saveState) return;
    try {
      await opts.saveState(state);
    } catch {
      // best-effort: saveState 오류는 압축 결과를 깨지 않는다
    }
  }

  return {
    async compact(req: CompactionRequest): Promise<CompactionResult> {
      if (req.signal?.aborted) {
        return { recap: "", droppedCount: 0 };
      }
      const keepTail = Math.max(0, Math.floor(req.keepTail));
      const headEnd = req.messages.length - keepTail;
      if (headEnd <= 0) {
        return { recap: "", droppedCount: 0 };
      }

      const head = req.messages.slice(0, headEnd);
      const prevState = await resolvePrevState();
      const priorSuperseded = prevState ? new Set(prevState.sections.supersededValues) : undefined;
      const extracted = extractAnchoredHandoff(head, priorSuperseded);
      const merged = mergeSections(prevState?.sections, extracted);

      const totalCompacted = (prevState?.compactedCount ?? 0) + head.length;
      const rawRecap = formatAnchoredHandoff(merged, totalCompacted, keepTail, headerLabel);
      const recap = fitToTokenBudget(rawRecap, req.targetTokens);

      const nextState: AnchoredCompactionState = {
        version: 1,
        sections: merged,
        lastRecap: recap,
        ...(prevState?.lastHandoff ? { lastHandoff: prevState.lastHandoff } : {}),
        compactedCount: totalCompacted,
        updatedAt: Date.now(),
      };
      await persistStateBestEffort(nextState);

      return { recap, droppedCount: head.length };
    },

    async attachHandoff(blob: HandoffBlob): Promise<void> {
      const prevState = await resolvePrevState();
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
        sections: baseSections,
        lastRecap: prevState?.lastRecap ?? blob.recap,
        lastHandoff: blob,
        compactedCount: prevState?.compactedCount ?? 0,
        updatedAt: Date.now(),
      };
      await persistStateBestEffort(nextState);
    },
  };
}
