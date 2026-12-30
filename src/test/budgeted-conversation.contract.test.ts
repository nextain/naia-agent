import { describe, it, expect } from "vitest";
import { conversationMessageCost, DEFAULT_CONVERSATION_MAX_TOKENS, estimateConversationTokens, makeBudgetedConversation } from "../main/adapters/budgeted-conversation.js";
import { threadToolRound, type ChatMessage } from "../main/domain/chat.js";

// @spec SPEC-007  (REQ-009 / UC-012 — 토큰예산 대화 압축)
const m = (role: ChatMessage["role"], content: string, extra?: Partial<ChatMessage>): ChatMessage =>
  ({ role, content, ...extra });

describe("budgeted-conversation (SPEC-007) — 토큰예산 대화 조립", () => {
  it("예산 이내(짧은 대화)면 메시지를 그대로 두고 systemPrompt 를 보존한다", () => {
    const conv = makeBudgetedConversation({ maxTokens: 1000 });
    const messages = [m("user", "안녕"), m("assistant", "반가워요"), m("user", "오늘 어때")];
    const out = conv.assemble({ messages, systemPrompt: "친절하게" });
    expect(out.messages).toHaveLength(3);
    expect(out.systemPrompt).toBe("친절하게");
  });

  it("예산 초과면 오래된 메시지를 절단하고 최신을 유지한다", () => {
    const conv = makeBudgetedConversation({ maxTokens: 100 }); // ≈400자 예산
    const big = "x".repeat(200);
    const out = conv.assemble({ messages: [m("user", big), m("assistant", big), m("user", "최신")] });
    expect(out.messages.length).toBeLessThan(3); // 오래된 것 절단됨
    expect(out.messages[out.messages.length - 1]!.content).toBe("최신"); // 최신 보존
  });

  it("최신 메시지 하나가 예산을 초과해도 그 메시지는 항상 유지한다", () => {
    const conv = makeBudgetedConversation({ maxTokens: 1 });
    const huge = "y".repeat(10000);
    const out = conv.assemble({ messages: [m("user", "옛것"), m("user", huge)] });
    expect(out.messages).toHaveLength(1);
    expect(out.messages[0]!.content).toBe(huge);
  });

  it("systemPrompt 는 항상 보존되며 예산에 함께 계산된다", () => {
    const conv = makeBudgetedConversation({ maxTokens: 100 });
    const out = conv.assemble({ messages: [m("user", "a"), m("user", "b")], systemPrompt: "sys" });
    expect(out.systemPrompt).toBe("sys");
  });

  it("절단 후 선두에 고아 tool 결과(앞선 assistant 라운드가 잘린)를 남기지 않는다", () => {
    const conv = makeBudgetedConversation({ maxTokens: 30 }); // 작게 → tool 라운드 중간으로 절단 유도
    const big = "z".repeat(80);
    const messages: ChatMessage[] = [
      m("user", big),
      m("assistant", "", { toolCalls: [{ id: "c1", name: "t", args: {} }] as unknown as ChatMessage["toolCalls"] }),
      m("tool", big, { toolCallId: "c1" }),
      m("user", "final"),
    ];
    const out = conv.assemble({ messages });
    expect(out.messages[0]!.role).not.toBe("tool"); // 선두 고아 tool 없음
    expect(out.messages[out.messages.length - 1]!.content).toBe("final");
  });

  // codex 적대리뷰 보강: tool 라운드 원자성 + toolCalls payload 예산 계산
  it("최신 tool 라운드(assistant+tool)는 예산이 빠듯해도 원자적으로 함께 보존한다(고아 tool 단독 금지)", () => {
    const conv = makeBudgetedConversation({ maxTokens: 1 }); // 4자 예산 — 단독 tool 보존 유혹 상황
    const messages: ChatMessage[] = [
      m("assistant", "", { toolCalls: [{ id: "c1", name: "t", args: {} }] as unknown as ChatMessage["toolCalls"] }),
      m("tool", "결과", { toolCallId: "c1" }),
    ];
    const out = conv.assemble({ messages });
    expect(out.messages).toHaveLength(2); // 둘 다 보존 — assistant 없는 고아 tool 금지
    expect(out.messages[0]!.role).toBe("assistant");
  });

  it("assistant.toolCalls payload(거대 args)도 예산에 계산되어 절단을 유발한다", () => {
    const conv = makeBudgetedConversation({ maxTokens: 100 }); // ≈400자
    const hugeArgs = "q".repeat(2000); // content 가 아닌 toolCalls 안에 큰 payload
    const messages: ChatMessage[] = [
      m("assistant", "", { toolCalls: [{ id: "c1", name: "search", args: hugeArgs }] as unknown as ChatMessage["toolCalls"] }),
      m("tool", "ok", { toolCallId: "c1" }),
      m("user", "최신질문"),
    ];
    const out = conv.assemble({ messages });
    // payload 를 계산하지 않으면 라운드가 예산에 들어와 length 3 이 됨 → 1 이어야 정상(절단)
    expect(out.messages).toHaveLength(1);
    expect(out.messages[0]!.content).toBe("최신질문");
  });
});

it("CJK 20k history is bounded by 6000 tokens", () => {
  const messages = Array.from({ length: 20 }, () => m("assistant", "한".repeat(1000)));
  messages.push(m("user", "최근"));
  const out = makeBudgetedConversation({ maxTokens: 6000 }).assemble({ messages });
  expect(out.messages.reduce((n, x) => n + x.content.length, 0)).toBeLessThanOrEqual(6000);
});
it("English keeps the existing 4 chars/token boundary", () => {
  const messages = [m("assistant", "x".repeat(200)), m("assistant", "x".repeat(160)), m("user", "hi")];
  expect(makeBudgetedConversation({ maxTokens: 100 }).assemble({ messages }).messages).toEqual(messages.slice(1));
});
it("latest user survives trailing tool rounds even over budget", () => {
  const messages = [m("user", "old"), m("user", "latest"), m("assistant", "", { toolCalls: [{ id: "a", name: "t", args: {} }] }), m("tool", "result", { toolCallId: "a" })];
  expect(makeBudgetedConversation({ maxTokens: 1 }).assemble({ messages }).messages).toEqual(messages.slice(1));
});

describe("#176 검수 지적 2·4 — 합성 user 와 비-CJK 비용", () => {
  it("도구 이미지 운반 user 가 붙어도 실제 질문과 현재 도구 라운드를 남긴다", () => {
    const msgs = threadToolRound(
      [m("user", "예전 질문"), m("assistant", "예전 답"), m("user", "스크린샷의 텍스트를 읽어줘")],
      "",
      [{ id: "call_1", name: "screenshot", args: {} }],
      [{ output: "ok", images: [{ mimeType: "image/png", data: "AAAA" }] }],
    );
    const out = makeBudgetedConversation({ maxTokens: 15 }).assemble({ messages: msgs }).messages;
    expect(out.map((x) => x.role)).toEqual(["user", "assistant", "tool", "user"]);
    expect(out[0]!.content).toBe("스크린샷의 텍스트를 읽어줘");
    expect(out.at(-1)!.synthetic).toBe(true);
  });
  it("합성 재요청 지시문도 requiredFrom 을 옮기지 않는다", () => {
    const messages = [m("user", "old"), m("user", "real"), m("assistant", "약속만 함"), m("user", "지금 실행하라", { synthetic: true })];
    expect(makeBudgetedConversation({ maxTokens: 1 }).assemble({ messages }).messages).toEqual(messages.slice(1));
  });
  it("이모지·CJK 문장부호·코드·이미지를 과소추정하지 않는다", () => {
    expect(estimateConversationTokens("😀".repeat(1000))).toBeGreaterThanOrEqual(2000);
    expect(estimateConversationTokens("。、「」…".repeat(200))).toBeGreaterThanOrEqual(1000);
    expect(estimateConversationTokens("{\"a\":1,\"b\":[1,2,3],\"c\":\"x\"}\n".repeat(160))).toBeGreaterThanOrEqual(1800);
    expect(conversationMessageCost(m("user", "봐줘", { inlineImages: [{ mimeType: "image/png", data: "A".repeat(40000) }] }))).toBeGreaterThanOrEqual(1000);
  });
});

describe("기본 대화 컨텍스트 예산 확대 (64,000 토큰)", () => {
  it("DEFAULT_CONVERSATION_MAX_TOKENS 를 64,000으로 노출한다", () => {
    expect(DEFAULT_CONVERSATION_MAX_TOKENS).toBe(64_000);
  });

  it("기본 makeBudgetedConversation()은 25,000자 systemPrompt 와 6개 이상 멀티턴 메시지를 전원 보존한다", () => {
    const conv = makeBudgetedConversation();
    const systemPrompt = "S".repeat(25_000);
    const messages: ChatMessage[] = [
      m("user", "1턴 질문: 어제 얘기한 프로젝트 일정 기억해?"),
      m("assistant", "1턴 답변: 네, 금요일 마일스톤 정리했습니다."),
      m("user", "2턴 질문: 디자인 시안 피드백은 반영됐어?"),
      m("assistant", "2턴 답변: 헤더 레이아웃과 폰트 크기를 수정했습니다."),
      m("user", "3턴 질문: 테스트 커버리지 목표도 알려줘"),
      m("assistant", "3턴 답변: 핵심 경로 회귀 테스트 100% 통과가 목표입니다."),
      m("user", "4턴 질문: 그럼 다음 단계로 넘어가자"),
    ];
    const out = conv.assemble({ messages, systemPrompt });
    expect(out.systemPrompt).toBe(systemPrompt);
    expect(out.messages).toHaveLength(messages.length);
    expect(out.messages.map((x) => x.content)).toEqual(messages.map((x) => x.content));
  });
});
