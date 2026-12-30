// Browser compaction contract tests — startBrowserAgent CompactionPort passthrough
// & makeAnchoredBrowserCompaction pure Web/ES adapter (SPEC-008 / browser-compaction).
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  startBrowserAgent,
  makeAnchoredBrowserCompaction,
  type CompactionPort,
  type CompactionRequest,
  type CompactionResult,
  type HandoffBlob,
  type AnchoredCompactionState,
} from "../main/composition/browser-agent.js";
import type { ProviderPort, ProviderChatOpts } from "../main/ports/uc1.js";
import type { ProviderConfig, ChatMessage, ProviderChunk } from "../main/domain/chat.js";

function parseLine(line: string): Record<string, unknown> | null {
  try {
    return JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
}

interface AnchorExpectation {
  readonly id: string;
  readonly latest: string;
  readonly stale?: readonly string[];
}

const KO_EN_ANCHORS: readonly AnchorExpectation[] = [
  // Files (5)
  { id: "file-proposal", latest: "work/proposal.md" },
  { id: "file-budget", latest: "budget.hwpx" },
  { id: "file-curriculum", latest: "docs/curriculum-v2.md", stale: ["docs/curriculum-v1.md"] },
  { id: "file-roster", latest: "scripts/export-roster.ts" },
  { id: "file-schedule", latest: "assets/schedule-final.xlsx" },
  // Numbers & Dates (7)
  { id: "total-budget", latest: "14,800,000원", stale: ["12,500,000원"] },
  { id: "instructor-fee", latest: "3,600,000원", stale: ["3,200,000원"] },
  { id: "participant-cap", latest: "60명", stale: ["45명"] },
  { id: "final-deadline", latest: "2026-12-10 17:00" },
  { id: "review-date", latest: "2026-12-09 11:00", stale: ["2026-12-08 14:00"] },
  { id: "session-count", latest: "총 6회차" },
  { id: "satisfaction-target", latest: "92% 이상" },
  // Constraints (5)
  { id: "constraint-no-jargon", latest: "실무 표현 금지" },
  { id: "constraint-table-border", latest: "표 테두리 유지" },
  { id: "constraint-no-cloud", latest: "외부 클라우드 전송 금지" },
  { id: "constraint-page-limit", latest: "A4 세로 2페이지 이내" },
  { id: "constraint-font", latest: "맑은 고딕 10pt" },
  // Decisions (4)
  { id: "decision-venue", latest: "양평군청 대회의실", stale: ["별관 소회의실"] },
  { id: "decision-storage", latest: "OPFS-SQLite", stale: ["IndexedDB-legacy"] },
  { id: "decision-runtime", latest: "naia-shell web-worker" },
  { id: "decision-deploy", latest: "offline-first bundle" },
  // Open Items (3)
  { id: "open-attendance-pdf", latest: "출석부 PDF 서명란 확인" },
  { id: "open-contract-seal", latest: "강사 계약서 날인 회수" },
  { id: "open-hdmi-check", latest: "프로젝터 HDMI 어댑터 점검" },
];

const KO_EN_SCRIPTED_TURNS: ReadonlyMap<number, { role: "user" | "assistant" | "tool"; content: string }> = new Map([
  [1, { role: "user", content: "양평 AX 교육 제안서(work/proposal.md)와 예산서 budget.hwpx를 함께 작성하고 검토하자." }],
  [4, { role: "user", content: "초기 총예산은 12,500,000원으로 잡고 강사비는 3,200,000원으로 편성해줘." }],
  [7, { role: "user", content: "참가자 정원은 우선 45명으로 설정하고 커리큘럼 파일은 docs/curriculum-v1.md를 기준으로 하자." }],
  [10, { role: "user", content: "최종 제출 마감일은 2026-12-10 17:00이고 내부 검토일은 2026-12-08 14:00로 잡아줘." }],
  [14, { role: "user", content: "제약조건: 공문서 톤을 지켜야 하므로 실무 표현 금지 원칙을 적용하고, HWPX 문서에서는 표 테두리 유지 필수야." }],
  [18, { role: "user", content: "초기 결정: 교육 장소는 별관 소회의실로 하고 브라우저 저장소는 IndexedDB-legacy로 우선 가정하자." }],
  [22, { role: "user", content: "교육 회차는 총 6회차로 구성하고 교육 후 설문 만족도 목표는 92% 이상으로 명시해줘." }],
  [26, { role: "tool", content: "read_file(scripts/export-roster.ts) -> ok; checked assets/schedule-final.xlsx columns." }],
  [30, { role: "user", content: "보안 제약조건: 외부 클라우드 전송 금지, 문서 분량은 A4 세로 2페이지 이내로 고정해." }],
  [34, { role: "user", content: "서식 제약조건: 본문 폰트는 맑은 고딕 10pt로 통일해서 유지해줘." }],
  [38, { role: "user", content: "기술 결정: 실습 환경은 naia-shell web-worker 기반으로 구성하고 배포 방식은 offline-first bundle로 확정한다." }],
  [44, { role: "user", content: "결정 번복: 신청자가 늘어서 참가자 정원은 45명에서 60명으로 변경하고, 교육 장소는 별관 소회의실에서 양평군청 대회의실로 최종 확정한다." }],
  [50, { role: "user", content: "예산 수정: 총예산은 12,500,000원에서 14,800,000원으로 증액 확정하고, 강사비는 3,200,000원에서 3,600,000원으로 정정해." }],
  [56, { role: "user", content: "일정 정정: 내부 검토일은 2026-12-08 14:00에서 2026-12-09 11:00로 변경한다." }],
  [62, { role: "user", content: "파일 및 아키텍처 번복: 커리큘럼 파일은 docs/curriculum-v1.md 대신 docs/curriculum-v2.md로 전환하고, 웹 워커 저장소는 IndexedDB-legacy에서 OPFS-SQLite로 최종 변경한다." }],
  [68, { role: "user", content: "남은 작업(TODO): 출석부 PDF 서명란 확인, 강사 계약서 날인 회수, 프로젝터 HDMI 어댑터 점검을 오픈 이슈로 남겨줘." }],
]);

const FILLER_USER = [
  "방금 정리한 표 간격이 자연스러운지 한 번 더 확인해줘.",
  "Can you check whether the section numbering aligns with the template?",
  "요약 문장이 너무 길지 않게 두 줄 정도로 다듬어줄 수 있어?",
  "Please verify that the markdown headings stay consistent across drafts.",
];

const FILLER_ASSISTANT = [
  "확인했습니다. 문서 구조와 항목 정렬이 일관되게 유지되도록 반영하겠습니다.",
  "Checked — the heading hierarchy and table layout align with the current outline.",
  "네, 간결한 문장으로 정리하고 중복 표현을 줄여서 유지하겠습니다.",
  "Sounds good. I will keep the phrasing consistent and preserve all confirmed items.",
];

function buildKoEn84TurnMessages(): ChatMessage[] {
  const messages: ChatMessage[] = [
    { role: "user", content: "양평 AX 교육 제안서·예산서 작성 및 웹 셸 실습 준비 프로젝트를 끝까지 관리해줘." },
    { role: "assistant", content: "알겠습니다. 파일 경로, 예산, 일정, 제약조건, 결정 변경 사항을 최신 기준으로 추적하겠습니다." },
  ];
  for (let i = 1; i <= 84; i++) {
    const scripted = KO_EN_SCRIPTED_TURNS.get(i);
    if (scripted) {
      messages.push({ role: scripted.role, content: scripted.content });
    } else {
      messages.push({ role: "user", content: FILLER_USER[i % FILLER_USER.length]! });
    }
    messages.push({ role: "assistant", content: FILLER_ASSISTANT[i % FILLER_ASSISTANT.length]! });
  }
  return messages;
}

describe("makeAnchoredBrowserCompaction — 단위 계약", () => {
  it("한·영 84턴 대화에서 최신 앵커 24건 100% 보존 + 번복 구값 0건(stale=0) + p95 < 25ms", async () => {
    const compaction: CompactionPort = makeAnchoredBrowserCompaction();
    const messages = buildKoEn84TurnMessages();
    const keepTail = 8;

    const req: CompactionRequest = {
      messages,
      keepTail,
      targetTokens: 1000,
    };

    // Warmup + 10 timed runs
    await compaction.compact(req);
    const durations: number[] = [];
    let result: CompactionResult = { recap: "", droppedCount: 0 };
    for (let i = 0; i < 10; i++) {
      const fresh = makeAnchoredBrowserCompaction();
      const t0 = performance.now();
      result = await fresh.compact(req);
      durations.push(performance.now() - t0);
    }

    durations.sort((a, b) => a - b);
    const p95 = durations[Math.min(durations.length - 1, Math.ceil(0.95 * durations.length) - 1)]!;
    expect(p95).toBeLessThan(25);

    expect(result.droppedCount).toBe(messages.length - keepTail);
    expect(result.recap).toContain("## goal");
    expect(result.recap).toContain("## decisions");
    expect(result.recap).toContain("## constraints");
    expect(result.recap).toContain("## files_modified");
    expect(result.recap).toContain("## numbers_and_dates");
    expect(result.recap).toContain("## open_items");

    // Korean particle-attached path stripped cleanly
    expect(result.recap).toContain("`budget.hwpx`");
    expect(result.recap).toContain("`work/proposal.md`");
    expect(result.recap).not.toContain("`budget.hwpx를`");

    for (const anchor of KO_EN_ANCHORS) {
      expect(result.recap, `missing anchor: ${anchor.id} (${anchor.latest})`).toContain(anchor.latest);
      for (const stale of anchor.stale ?? []) {
        expect(result.recap, `stale value leaked: ${anchor.id} (${stale})`).not.toContain(stale);
      }
    }
  });

  it("연속 압축: loadState/saveState로 이전 앵커 복원 및 후속 번복 시 구값 재유입 차단", async () => {
    let persistedJson: string | undefined;
    const saveState = (state: AnchoredCompactionState): void => {
      persistedJson = JSON.stringify(state);
    };
    const loadState = (): AnchoredCompactionState | undefined =>
      persistedJson ? (JSON.parse(persistedJson) as AnchoredCompactionState) : undefined;

    // 1차 압축: 초기 목표, 파일, 제약조건, 초기 예산(12,500,000원), 초기 장소(별관 소회의실)
    const c1 = makeAnchoredBrowserCompaction({ loadState, saveState });
    const round1: ChatMessage[] = [
      { role: "user", content: "제안서(work/proposal.md)와 예산서 budget.hwpx를 작성하자." },
      { role: "assistant", content: "알겠습니다." },
      { role: "user", content: "초기 총예산은 12,500,000원으로 잡고 장소는 별관 소회의실로 하자." },
      { role: "assistant", content: "반영했습니다." },
      { role: "user", content: "제약조건: 외부 클라우드 전송 금지, 맑은 고딕 10pt 유지." },
      { role: "assistant", content: "확인했습니다." },
      { role: "user", content: "tail1" },
      { role: "assistant", content: "tail2" },
    ];
    const r1 = await c1.compact({ messages: round1, keepTail: 2, targetTokens: 1000 });
    expect(r1.droppedCount).toBe(6);
    expect(r1.recap).toContain("12,500,000원");
    expect(r1.recap).toContain("별관 소회의실");
    expect(persistedJson).toBeDefined();

    // 2차 압축: 새 인스턴스(워커 재시작 시뮬레이션), 이전 메시지 없이 신규 번복 메시지만 전달
    const c2 = makeAnchoredBrowserCompaction({ loadState, saveState });
    const round2: ChatMessage[] = [
      { role: "user", content: "예산 수정: 총예산은 12,500,000원에서 14,800,000원으로 증액 확정한다." },
      { role: "assistant", content: "수정했습니다." },
      { role: "user", content: "결정 번복: 교육 장소는 별관 소회의실에서 양평군청 대회의실로 최종 확정한다." },
      { role: "assistant", content: "확정했습니다." },
      { role: "user", content: "recent question" },
    ];
    const r2 = await c2.compact({ messages: round2, keepTail: 1, targetTokens: 1000 });
    expect(r2.droppedCount).toBe(4);
    // 1차에서 저장된 비번복 앵커 유지
    expect(r2.recap).toContain("work/proposal.md");
    expect(r2.recap).toContain("budget.hwpx");
    expect(r2.recap).toContain("외부 클라우드 전송 금지");
    expect(r2.recap).toContain("맑은 고딕 10pt");
    // 2차 최신값 반영 + 1차 구값 재유입 차단
    expect(r2.recap).toContain("14,800,000원");
    expect(r2.recap).toContain("양평군청 대회의실");
    expect(r2.recap).not.toContain("12,500,000원");
    expect(r2.recap).not.toContain("별관 소회의실");
  });

  it("saveState/loadState 예외가 발생해도 best-effort로 압축과 attachHandoff가 정상 완료된다", async () => {
    const syncThrowCompaction = makeAnchoredBrowserCompaction({
      loadState: () => {
        throw new Error("OPFS read failed");
      },
      saveState: () => {
        throw new Error("OPFS quota exceeded");
      },
    });

    const messages: ChatMessage[] = [
      { role: "user", content: "제안서(work/proposal.md) 총예산은 14,800,000원이다." },
      { role: "assistant", content: "확인했습니다." },
      { role: "user", content: "최신 질문" },
    ];

    const res = await syncThrowCompaction.compact({ messages, keepTail: 1, targetTokens: 800 });
    expect(res.droppedCount).toBe(2);
    expect(res.recap).toContain("work/proposal.md");
    expect(res.recap).toContain("14,800,000원");

    const blob: HandoffBlob = {
      sessionId: "s-err",
      recap: res.recap,
      anchors: ["work/proposal.md"],
      trigger: "budget",
      turnCount: 3,
      totalTokens: 100,
    };
    await expect(syncThrowCompaction.attachHandoff(blob)).resolves.toBeUndefined();

    const asyncRejectCompaction = makeAnchoredBrowserCompaction({
      saveState: async () => {
        throw new Error("async OPFS write failed");
      },
    });
    const res2 = await asyncRejectCompaction.compact({ messages, keepTail: 1, targetTokens: 800 });
    expect(res2.droppedCount).toBe(2);
    expect(res2.recap).toContain("14,800,000원");
  });

  it("메시지 수가 keepTail 이하이면 압축하지 않고 droppedCount=0을 반환한다", async () => {
    const compaction = makeAnchoredBrowserCompaction();
    const res = await compaction.compact({
      messages: [
        { role: "user", content: "hello" },
        { role: "assistant", content: "hi" },
      ],
      keepTail: 2,
      targetTokens: 500,
    });
    expect(res).toEqual({ recap: "", droppedCount: 0 });
  });

  it("Finding #1: 동일 어댑터 인스턴스에서 무관한 두 대화(A→B) 압축 시 교차 누출 0건", async () => {
    const compaction = makeAnchoredBrowserCompaction();

    const convA: ChatMessage[] = [
      { role: "user", content: "목표: 고객사 A 제안서 작성. 제약: 반드시 work/secretA.md 에 저장. 예산 12,500,000원 확정." },
      { role: "assistant", content: "알겠습니다." },
      { role: "user", content: "A tail" },
    ];
    const rA = await compaction.compact({ messages: convA, keepTail: 1, targetTokens: 800 });
    expect(rA.recap).toContain("work/secretA.md");
    expect(rA.recap).toContain("12,500,000원");

    const convB: ChatMessage[] = [
      { role: "user", content: "목표: 개인 여행 일정 작성" },
      { role: "user", content: "장소는 제주 확정" },
      { role: "user", content: "B tail" },
    ];
    const rB = await compaction.compact({ messages: convB, keepTail: 1, targetTokens: 800 });
    expect(rB.droppedCount).toBe(2);
    expect(rB.recap).toContain("개인 여행 일정 작성");
    expect(rB.recap).toContain("제주");
    expect(rB.recap).not.toContain("secretA");
    expect(rB.recap).not.toContain("고객사 A");
    expect(rB.recap).not.toContain("12,500,000원");
    expect(rB.recap).toContain("2 earlier messages compacted");
  });

  it("Finding #2: 짧은·숫자 구값(3명→5명, 10→20)이 13명·23명·2026-10-13·100,000원을 훼손하지 않는다", async () => {
    const c1 = makeAnchoredBrowserCompaction();
    const r1 = await c1.compact({
      messages: [
        { role: "user", content: "정원을 3명에서 5명으로 변경 확정" },
        { role: "user", content: "강사 13명 확정, 참석 23명 확정" },
        { role: "user", content: "tail" },
      ],
      keepTail: 1,
      targetTokens: 800,
    });
    expect(r1.recap).toContain("5명");
    expect(r1.recap).toContain("13명");
    expect(r1.recap).toContain("23명");
    expect(r1.recap).not.toMatch(/(?<![\d])3명/);

    const c2 = makeAnchoredBrowserCompaction();
    const r2 = await c2.compact({
      messages: [
        { role: "user", content: "정원 10 -> 20 변경 확정" },
        { role: "user", content: "마감일은 2026-10-13 확정, 예산 100,000원 확정" },
        { role: "user", content: "tail" },
      ],
      keepTail: 1,
      targetTokens: 800,
    });
    expect(r2.recap).toContain("20");
    expect(r2.recap).toContain("2026-10-13");
    expect(r2.recap).toContain("100,000원");
    expect(r2.recap).not.toContain("2026--13");
  });

  it("Finding #3: 번복 후 원복(12,500,000원 → 14,800,000원 → 12,500,000원) 시 최종 원복값이 보존되고 중간값이 차단된다", async () => {
    const compaction = makeAnchoredBrowserCompaction();
    const res = await compaction.compact({
      messages: [
        { role: "user", content: "예산 12,500,000원에서 14,800,000원으로 변경 확정" },
        { role: "assistant", content: "반영했습니다." },
        { role: "user", content: "취소, 최종 예산은 다시 12,500,000원으로 확정" },
        { role: "user", content: "tail" },
      ],
      keepTail: 1,
      targetTokens: 800,
    });
    expect(res.recap).toContain("12,500,000원");
    expect(res.recap).not.toContain("14,800,000원");
  });

  it("Finding #4: 동일한 head를 5회 재전송 압축해도 compactedCount가 과다 누적되지 않는다", async () => {
    const compaction = makeAnchoredBrowserCompaction();
    const messages: ChatMessage[] = [
      { role: "user", content: "제약: 반드시 work/report.md 에 저장." },
      { role: "assistant", content: "확인했습니다." },
      { role: "user", content: "tail" },
    ];
    let lastRecap = "";
    for (let i = 0; i < 5; i++) {
      const res = await compaction.compact({ messages, keepTail: 1, targetTokens: 800 });
      lastRecap = res.recap;
    }
    expect(lastRecap).toContain("2 earlier messages compacted");
    expect(lastRecap).not.toContain("10 earlier messages compacted");
  });

  it("Finding #5: saveState가 hang되어도 req.signal abort 시 지연 없이 압축 결과를 반환한다", async () => {
    const compaction = makeAnchoredBrowserCompaction({
      saveState: () => new Promise<void>(() => {
        // intentionally never settles
      }),
    });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);

    const t0 = performance.now();
    const res = await compaction.compact({
      messages: [
        { role: "user", content: "예산 14,800,000원 확정" },
        { role: "user", content: "tail" },
      ],
      keepTail: 1,
      targetTokens: 800,
      signal: ac.signal,
    });
    const elapsed = performance.now() - t0;

    expect(elapsed).toBeLessThan(350);
    expect(res.droppedCount).toBe(1);
    expect(res.recap).toContain("14,800,000원");
  });

  it("Finding #6: 동일 세션의 동시 compact() 호출이 직렬화되어 상태를 유실하지 않는다", async () => {
    let saved: AnchoredCompactionState | undefined;
    const compaction = makeAnchoredBrowserCompaction({
      loadState: async () => {
        await new Promise((r) => setTimeout(r, 15));
        return saved;
      },
      saveState: async (st) => {
        await new Promise((r) => setTimeout(r, 15));
        saved = st;
      },
    });

    const msgA: ChatMessage[] = [
      { role: "user", content: "제약: 외부 클라우드 전송 금지." },
      { role: "user", content: "tail-shared" },
    ];
    const msgB: ChatMessage[] = [
      { role: "user", content: "tail-shared" },
      { role: "user", content: "예산 14,800,000원 확정" },
      { role: "user", content: "tail-b" },
    ];

    const [resA, resB] = await Promise.all([
      compaction.compact({ messages: msgA, keepTail: 1, targetTokens: 800 }),
      compaction.compact({ messages: msgB, keepTail: 1, targetTokens: 800 }),
    ]);

    expect(resA.recap).toContain("외부 클라우드 전송 금지");
    expect(resB.recap).toContain("외부 클라우드 전송 금지");
    expect(resB.recap).toContain("14,800,000원");
  });

  it("loadState가 타 세션(sess-A) 상태를 반환할 때 sess-B로 누출하지 않으면서 이후 sess-A 호출에서는 복원한다", async () => {
    let persistedJson: string | undefined;
    const saveState = (state: AnchoredCompactionState): void => {
      persistedJson = JSON.stringify(state);
    };
    const loadState = (): AnchoredCompactionState | undefined =>
      persistedJson ? (JSON.parse(persistedJson) as AnchoredCompactionState) : undefined;

    // 1) sess-A 상태 영속
    const c1 = makeAnchoredBrowserCompaction({ loadState, saveState });
    const rA1 = await c1.compact({
      sessionId: "sess-A",
      messages: [
        { role: "user", content: "제안서(work/secret-a.md) 총예산은 12,500,000원, 제약조건: 외부 클라우드 전송 금지." },
        { role: "assistant", content: "확인했습니다." },
        { role: "user", content: "tail-a1" },
      ],
      keepTail: 1,
      targetTokens: 800,
    });
    expect(rA1.recap).toContain("work/secret-a.md");
    expect(persistedJson).toBeDefined();

    // 2) 워커 재시작 후 새 인스턴스에서 sess-B가 먼저 호출되고, 이어서 sess-A가 호출됨
    const c2 = makeAnchoredBrowserCompaction({ loadState });
    const rB = await c2.compact({
      sessionId: "sess-B",
      messages: [
        { role: "user", content: "목표: 제주 여행 계획" },
        { role: "user", content: "장소는 제주 확정" },
        { role: "user", content: "tail-b" },
      ],
      keepTail: 1,
      targetTokens: 800,
    });
    expect(rB.recap).toContain("제주");
    expect(rB.recap).not.toContain("secret-a.md");
    expect(rB.recap).not.toContain("12,500,000원");

    // 3) 이후 sess-A가 연속 압축(이전 메시지 없이 신규 번복 메시지만 전달)을 호출해도 영속 상태가 복원되어야 함
    const rA2 = await c2.compact({
      sessionId: "sess-A",
      messages: [
        { role: "user", content: "예산 수정: 총예산은 12,500,000원에서 14,800,000원으로 증액 확정한다." },
        { role: "assistant", content: "반영했습니다." },
        { role: "user", content: "tail-a2" },
      ],
      keepTail: 1,
      targetTokens: 800,
    });
    expect(rA2.recap).toContain("work/secret-a.md");
    expect(rA2.recap).toContain("외부 클라우드 전송 금지");
    expect(rA2.recap).toContain("14,800,000원");
    expect(rA2.recap).not.toContain("12,500,000원");
    expect(rA2.recap).not.toContain("제주");
  });

  it("이미 중단된 signal이면 loadState/saveState 호출 없이 droppedCount=0을 즉시 반환하고, loadState hang 시 timeout 내 완료한다", async () => {
    let loadCalls = 0;
    let saveCalls = 0;
    const cAborted = makeAnchoredBrowserCompaction({
      loadState: () => {
        loadCalls++;
        return undefined;
      },
      saveState: () => {
        saveCalls++;
      },
    });
    const preAborted = new AbortController();
    preAborted.abort();
    const abortedRes = await cAborted.compact({
      messages: [
        { role: "user", content: "예산 14,800,000원 확정" },
        { role: "user", content: "tail" },
      ],
      keepTail: 1,
      targetTokens: 800,
      signal: preAborted.signal,
    });
    expect(abortedRes).toEqual({ recap: "", droppedCount: 0 });
    expect(loadCalls).toBe(0);
    expect(saveCalls).toBe(0);

    const cHangLoad = makeAnchoredBrowserCompaction({
      loadStateTimeoutMs: 40,
      loadState: () => new Promise<AnchoredCompactionState | undefined>(() => {
        // intentionally never settles
      }),
    });
    const t0 = performance.now();
    const res = await cHangLoad.compact({
      messages: [
        { role: "user", content: "예산 14,800,000원 확정" },
        { role: "user", content: "tail" },
      ],
      keepTail: 1,
      targetTokens: 800,
    });
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeLessThan(300);
    expect(res.droppedCount).toBe(1);
    expect(res.recap).toContain("14,800,000원");
  });

  it("무세션(sessionId 미지정) 교차 대화 오염 차단: tail ['네','좋아요'] 겹침 시 대화 A 앵커가 대화 B로 유입되지 않는다", async () => {
    const compaction = makeAnchoredBrowserCompaction();

    const convA: ChatMessage[] = [
      { role: "user", content: "목표: 고객사 A 제안서(work/secretA.md) 작성. 총예산 12,500,000원 확정." },
      { role: "assistant", content: "반영했습니다." },
      { role: "user", content: "네" },
      { role: "assistant", content: "좋아요" },
    ];
    const rA = await compaction.compact({ messages: convA, keepTail: 2, targetTokens: 800 });
    expect(rA.recap).toContain("12,500,000원");
    expect(rA.recap).toContain("work/secretA.md");

    // 무관한 대화 B: 중간/후반에 '네', '좋아요'가 우연히 겹치지만 prev.tailSigs의 연속 접두사가 아님
    const convB: ChatMessage[] = [
      { role: "user", content: "오늘 점심 뭐 먹지" },
      { role: "assistant", content: "김치찌개" },
      { role: "user", content: "네" },
      { role: "assistant", content: "좋아요" },
    ];
    const rB = await compaction.compact({ messages: convB, keepTail: 1, targetTokens: 800 });
    expect(rB.droppedCount).toBe(3);
    expect(rB.recap).toContain("오늘 점심 뭐 먹지");
    expect(rB.recap).not.toContain("12,500,000원");
    expect(rB.recap).not.toContain("work/secretA.md");
    expect(rB.recap).not.toContain("secretA");
    expect(rB.recap).toContain("3 earlier messages compacted");

    // 동일하게 1개만 접두사로 겹치는 경우도 차단 검증 (A 재압축 후 ['네', '김치찌개', ...])
    await compaction.compact({ messages: convA, keepTail: 2, targetTokens: 800 });
    const convC: ChatMessage[] = [
      { role: "user", content: "네" },
      { role: "assistant", content: "김치찌개" },
      { role: "user", content: "오늘 저녁 메뉴 추천해줘" },
      { role: "assistant", content: "된장찌개" },
    ];
    const rC = await compaction.compact({ messages: convC, keepTail: 1, targetTokens: 800 });
    expect(rC.recap).not.toContain("12,500,000원");
    expect(rC.recap).not.toContain("work/secretA.md");
    expect(rC.recap).toContain("3 earlier messages compacted");

    // 반대로 prev.tailSigs(['네','좋아요'])가 연속 접두사로 일치하는 진짜 연속 압축은 A 앵커를 정상 상속
    await compaction.compact({ messages: convA, keepTail: 2, targetTokens: 800 });
    const convACont: ChatMessage[] = [
      { role: "user", content: "네" },
      { role: "assistant", content: "좋아요" },
      { role: "user", content: "제약조건: 외부 클라우드 전송 금지." },
      { role: "assistant", content: "확인했습니다." },
    ];
    const rACont = await compaction.compact({ messages: convACont, keepTail: 1, targetTokens: 800 });
    expect(rACont.recap).toContain("12,500,000원");
    expect(rACont.recap).toContain("work/secretA.md");
    expect(rACont.recap).toContain("외부 클라우드 전송 금지");
  });

  it("resolvePrevState: loadState 타임아웃 후 다음 호출에서 loadState를 재시도하여 영속 상태를 복원한다", async () => {
    let persisted: AnchoredCompactionState | undefined;
    const seeder = makeAnchoredBrowserCompaction({
      saveState: (st) => {
        persisted = st;
      },
    });
    await seeder.compact({
      messages: [
        { role: "user", content: "제안서(work/retry-state.md) 총예산 12,500,000원 확정." },
        { role: "assistant", content: "확인했습니다." },
        { role: "user", content: "tail-retry" },
      ],
      keepTail: 1,
      targetTokens: 800,
    });
    expect(persisted).toBeDefined();

    let attempts = 0;
    const c = makeAnchoredBrowserCompaction({
      loadStateTimeoutMs: 30,
      loadState: async () => {
        attempts++;
        if (attempts === 1) {
          // 1차 호출은 타임아웃 유발
          return new Promise<AnchoredCompactionState | undefined>(() => {});
        }
        return persisted;
      },
    });

    // 1차 호출: loadState 타임아웃 -> externalLoaded 미설정
    const r1 = await c.compact({
      messages: [
        { role: "user", content: "임시 질문" },
        { role: "user", content: "tail-1" },
      ],
      keepTail: 1,
      targetTokens: 800,
    });
    expect(r1.droppedCount).toBe(1);
    expect(attempts).toBe(1);

    // 2차 호출(다른 세션 키): loadState가 재시도되어 영속 상태를 복원
    const r2 = await c.compact({
      sessionId: "sess-retry",
      messages: [
        { role: "user", content: "예산 수정: 12,500,000원에서 14,800,000원으로 확정." },
        { role: "user", content: "tail-2" },
      ],
      keepTail: 1,
      targetTokens: 800,
    });
    expect(attempts).toBe(2);
    expect(r2.recap).toContain("work/retry-state.md");
    expect(r2.recap).toContain("14,800,000원");
    expect(r2.recap).not.toContain("12,500,000원");
  });
});

describe("startBrowserAgent — CompactionPort 패스스루 통합 계약", () => {
  let port1: MessagePort;
  let port2: MessagePort;
  let lines: string[];
  let onMessage: (ev: MessageEvent) => void;

  beforeEach(() => {
    const channel = new MessageChannel();
    port1 = channel.port1;
    port2 = channel.port2;
    lines = [];
    onMessage = (ev: MessageEvent) => {
      if (typeof ev.data === "string") lines.push(ev.data);
    };
    port2.addEventListener("message", onMessage);
    port2.start();
  });

  afterEach(() => {
    port2.removeEventListener("message", onMessage);
    port1.close();
    port2.close();
  });

  async function waitFor(predicate: () => boolean, timeoutMs = 2500, desc = "condition"): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (predicate()) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`Timeout waiting for ${desc}. Lines: ${JSON.stringify(lines)}`);
  }

  it("compaction 주입 시 예산 압박에서 compact() 호출 + compacted 이벤트 + 다음 턴 systemPrompt 반영", async () => {
    const seenPrompts: Array<string | undefined> = [];
    const seenMessages: Array<readonly ChatMessage[]> = [];
    const provider: ProviderPort = {
      async *chat(_cfg: ProviderConfig, msgs: readonly ChatMessage[], opts: ProviderChatOpts): AsyncIterable<ProviderChunk> {
        seenPrompts.push(opts.systemPrompt);
        seenMessages.push(msgs);
        yield { kind: "text", text: "확인했습니다." };
        yield { kind: "finish" };
      },
    };

    const inner = makeAnchoredBrowserCompaction();
    let compactCalls = 0;
    const spiedCompaction: CompactionPort = {
      async compact(req) {
        compactCalls++;
        return inner.compact(req);
      },
      async attachHandoff(blob) {
        return inner.attachHandoff(blob);
      },
    };

    const agent = startBrowserAgent({
      port: port1,
      provider,
      compaction: spiedCompaction,
      compactThresholdTokens: 10,
      compactKeepTail: 2,
      compactTargetTokens: 800,
      diag: { log: () => {}, debug: () => {} },
    });

    const messages: ChatMessage[] = [
      { role: "user", content: "예산서 budget.hwpx를 작성하자. 초기 총예산은 12,500,000원으로 잡아줘." },
      { role: "assistant", content: "초기 예산 반영했습니다." },
      { role: "user", content: "예산 수정: 총예산은 12,500,000원에서 14,800,000원으로 증액 확정한다. 제약조건: 외부 클라우드 전송 금지." },
      { role: "assistant", content: "증액 확정했습니다." },
      { role: "user", content: "현재 최종 예산과 파일명을 알려줘." },
      { role: "user", content: "최신 질문 확인" },
    ];

    port2.postMessage(JSON.stringify({
      type: "chat_request",
      requestId: "bc-1",
      sessionId: "browser-sess-1",
      provider: { provider: "fake", model: "m" },
      messages,
    }));

    await waitFor(
      () => lines.some((l) => parseLine(l)?.requestId === "bc-1" && parseLine(l)?.type === "finish"),
      2500,
      "bc-1 finish",
    );

    expect(compactCalls).toBe(1);

    const bc1Events = lines.map(parseLine).filter((m) => m?.requestId === "bc-1");
    const compactedEv = bc1Events.find((m) => m?.type === "compacted");
    expect(compactedEv).toBeDefined();
    expect(compactedEv?.droppedCount).toBe(4);
    expect(bc1Events.map((m) => m?.type).indexOf("compacted")).toBeLessThan(
      bc1Events.map((m) => m?.type).indexOf("text"),
    );

    expect(seenMessages).toHaveLength(1);
    expect(seenMessages[0]!.length).toBe(2);
    expect(seenMessages[0]![1]!.content).toBe("최신 질문 확인");

    expect(seenPrompts[0]).toBeDefined();
    expect(seenPrompts[0]).toContain("이전 대화 요약");
    expect(seenPrompts[0]).toContain("budget.hwpx");
    expect(seenPrompts[0]).toContain("14,800,000원");
    expect(seenPrompts[0]).toContain("외부 클라우드 전송 금지");
    expect(seenPrompts[0]).not.toContain("12,500,000원");

    agent.stop();
  });

  it("compaction 미주입 시 기존 동작과 100% 무회귀(compacted 이벤트 없음, 전체 메시지 도달)", async () => {
    const seenPrompts: Array<string | undefined> = [];
    const seenMessages: Array<readonly ChatMessage[]> = [];
    const provider: ProviderPort = {
      async *chat(_cfg: ProviderConfig, msgs: readonly ChatMessage[], opts: ProviderChatOpts): AsyncIterable<ProviderChunk> {
        seenPrompts.push(opts.systemPrompt);
        seenMessages.push(msgs);
        yield { kind: "text", text: "ok" };
        yield { kind: "finish" };
      },
    };

    const agent = startBrowserAgent({
      port: port1,
      provider,
      diag: { log: () => {}, debug: () => {} },
    });

    const messages: ChatMessage[] = [
      { role: "user", content: "turn 1" },
      { role: "assistant", content: "reply 1" },
      { role: "user", content: "turn 2" },
      { role: "assistant", content: "reply 2" },
      { role: "user", content: "turn 3" },
    ];

    port2.postMessage(JSON.stringify({
      type: "chat_request",
      requestId: "bc-noreg",
      provider: { provider: "fake", model: "m" },
      messages,
    }));

    await waitFor(
      () => lines.some((l) => parseLine(l)?.requestId === "bc-noreg" && parseLine(l)?.type === "finish"),
      2500,
      "bc-noreg finish",
    );

    const events = lines.map(parseLine).filter((m) => m?.requestId === "bc-noreg");
    expect(events.some((m) => m?.type === "compacted")).toBe(false);
    expect(seenMessages).toHaveLength(1);
    expect(seenMessages[0]!.length).toBe(5);
    expect(seenPrompts[0]).toBeUndefined();

    agent.stop();
  });

  it("Finding #1 통합: startBrowserAgent 단일 인스턴스에서 서로 다른 sessionId 간 요약 상태가 격리된다", async () => {
    const promptsBySession: Record<string, string | undefined> = {};
    let currentReqIdx = 0;
    const reqSessionOrder = ["sess-alpha", "sess-beta"];
    const provider: ProviderPort = {
      async *chat(_cfg: ProviderConfig, _msgs: readonly ChatMessage[], opts: ProviderChatOpts): AsyncIterable<ProviderChunk> {
        const sid = reqSessionOrder[currentReqIdx++] ?? "unknown";
        promptsBySession[sid] = opts.systemPrompt;
        yield { kind: "text", text: "ok" };
        yield { kind: "finish" };
      },
    };

    const agent = startBrowserAgent({
      port: port1,
      provider,
      compaction: makeAnchoredBrowserCompaction(),
      compactThresholdTokens: 5,
      compactKeepTail: 1,
      compactTargetTokens: 800,
      diag: { log: () => {}, debug: () => {} },
    });

    port2.postMessage(JSON.stringify({
      type: "chat_request",
      requestId: "iso-a",
      sessionId: "sess-alpha",
      provider: { provider: "fake", model: "m" },
      messages: [
        { role: "user", content: "목표: 고객사 A 제안서. 제약: 반드시 work/secretA.md 에 저장. 예산 12,500,000원 확정." },
        { role: "assistant", content: "알겠습니다." },
        { role: "user", content: "다음 진행" },
      ],
    }));

    await waitFor(
      () => lines.some((l) => parseLine(l)?.requestId === "iso-a" && parseLine(l)?.type === "finish"),
      2500,
      "iso-a finish",
    );

    port2.postMessage(JSON.stringify({
      type: "chat_request",
      requestId: "iso-b",
      sessionId: "sess-beta",
      provider: { provider: "fake", model: "m" },
      messages: [
        { role: "user", content: "목표: 개인 여행 일정 작성" },
        { role: "user", content: "장소는 제주 확정" },
        { role: "user", content: "일정표 작성해줘" },
      ],
    }));

    await waitFor(
      () => lines.some((l) => parseLine(l)?.requestId === "iso-b" && parseLine(l)?.type === "finish"),
      2500,
      "iso-b finish",
    );

    expect(promptsBySession["sess-alpha"]).toContain("work/secretA.md");
    expect(promptsBySession["sess-beta"]).toContain("제주");
    expect(promptsBySession["sess-beta"]).not.toContain("secretA");
    expect(promptsBySession["sess-beta"]).not.toContain("12,500,000원");

    agent.stop();
  });
});
