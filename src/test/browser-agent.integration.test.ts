// Test browser-agent — MessagePort 기반 Agent 통합 시험 (FE-05, FE-06, FE-10).
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  startBrowserAgent,
  makePersonaSourceStore,
  makeWorkspaceContextStore,
  makeBrowserReadTools,
  BROWSER_READ_TOOL_NAMES,
  makeWebLLMProvider,
  makeBudgetedConversation,
  type ConversationPort,
  type WorkspaceDirent,
  type PersonaFsRead,
  type WorkspaceFsRead,
  type BrowserReadFs,
  type WebLLMEngineLike,
  type WebLLMChatRequest,
} from "../main/composition/browser-agent.js";
import { makeOpenAICompatProvider } from "../main/adapters/openai-compat-provider.js";
import { calculateCost } from "../main/domain/cost.js";
import type { ProviderPort, ProviderChatOpts } from "../main/ports/uc1.js";
import type { ProviderConfig, ChatMessage, ProviderChunk } from "../main/domain/chat.js";

function parseLine(line: string): Record<string, unknown> | null {
  try {
    return JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

describe("browser-agent 통합 시험 (FE-05/FE-06)", () => {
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
      if (typeof ev.data === "string") {
        lines.push(ev.data);
      }
    };

    port2.addEventListener("message", onMessage);
    port2.start();
  });

  afterEach(() => {
    port2.removeEventListener("message", onMessage);
    port1.close();
    port2.close();
  });

  async function waitFor(
    predicate: () => boolean,
    timeoutMs = 2000,
    desc = "condition",
  ): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (predicate()) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(
      `Timeout waiting for ${desc} within ${timeoutMs}ms. Received lines: ${JSON.stringify(lines)}`,
    );
  }

  it("정상 요청 처리, 깨진 JSON 뒤 복구, stop() 뒤 줄 차단", async () => {
    const agent = startBrowserAgent({
      port: port1,
      diag: { log: () => {}, debug: () => {} },
    });

    // 1. 정상 요청 b1
    port2.postMessage(JSON.stringify({
      type: "chat_request",
      requestId: "b1",
      provider: { provider: "fake", model: "m" },
      messages: [{ role: "user", content: "hi" }],
    }));

    await waitFor(
      () => lines.some((l) => parseLine(l)?.requestId === "b1" && parseLine(l)?.type === "finish"),
      2000,
      "b1 finish",
    );

    const b1Msgs = lines.map(parseLine).filter((m) => m?.requestId === "b1");
    const b1Types = b1Msgs.map((m) => m?.type);
    const textIdx = b1Types.indexOf("text");
    const finishIdx = b1Types.indexOf("finish");
    expect(textIdx).toBeGreaterThanOrEqual(0);
    expect(finishIdx).toBeGreaterThanOrEqual(0);
    expect(textIdx).toBeLessThan(finishIdx);

    // 2. 깨진 JSON 줄 뒤 두 번째 요청 b2
    port2.postMessage('{"type":');
    port2.postMessage(JSON.stringify({
      type: "chat_request",
      requestId: "b2",
      provider: { provider: "fake", model: "m" },
      messages: [{ role: "user", content: "hi again" }],
    }));

    await waitFor(
      () => lines.some((l) => parseLine(l)?.requestId === "b2" && parseLine(l)?.type === "finish"),
      2000,
      "b2 finish",
    );

    const b2Msgs = lines.map(parseLine).filter((m) => m?.requestId === "b2");
    const b2Types = b2Msgs.map((m) => m?.type);
    expect(b2Types).toContain("text");
    expect(b2Types).toContain("finish");
    expect(b2Types.indexOf("text")).toBeLessThan(b2Types.indexOf("finish"));

    // 3. stop() 뒤 b3 요청 -> 500ms 동안 어떤 줄도 오지 않음
    agent.stop();
    const countBeforeB3 = lines.length;

    port2.postMessage(JSON.stringify({
      type: "chat_request",
      requestId: "b3",
      provider: { provider: "fake", model: "m" },
      messages: [{ role: "user", content: "after stop" }],
    }));

    await sleep(500);
    expect(lines.length).toBe(countBeforeB3);
  });

  const inputTokens = 1999;
  const outputTokens = 42;
  const pricedModel = "gpt-4o-mini";
  const estimatedCost = calculateCost(pricedModel, inputTokens, outputTokens);

  it.each([
    { name: "게이트웨이 USD 비용 전달", providerId: "nextain", model: "gpt-6.1-terra", costs: [0.0069043], expectedCost: 0.0069043 },
    { name: "0 USD 비용 보존", providerId: "nextain", model: pricedModel, costs: [0], expectedCost: 0 },
    { name: "호출별 비용 합산", providerId: "nextain", model: pricedModel, costs: [0.003, 0.004], expectedCost: 0.007 },
    { name: "비용이 누락된 호출만 단가 적용", providerId: "nextain", model: pricedModel, costs: [0.004, undefined], expectedCost: 0.004 + estimatedCost },
    { name: "다른 공급자는 기존 단가 적용", providerId: "openai", model: pricedModel, costs: [0.004], expectedCost: estimatedCost },
  ])("R47 $name", async ({ providerId, model, costs, expectedCost }) => {
    let rounds = 0;
    const provider = makeOpenAICompatProvider({
      baseUrl: "https://gateway.test/v1",
      apiKey: "test",
      fetch: async () => {
        const cost = costs[rounds++];
        // 마지막 호출에만 본문을 보내 빈 답 후 재호출하는 경로를 검증한다.
        const choices = rounds === costs.length ? [{ delta: { content: "ok" } }] : [];
        const usage = { prompt_tokens: inputTokens, completion_tokens: outputTokens, cost };
        return new Response(`data: ${JSON.stringify({ choices, usage })}\n\ndata: [DONE]\n\n`);
      },
    });
    const agent = startBrowserAgent({ port: port1, provider, diag: { log: () => {} } });

    try {
      port2.postMessage(JSON.stringify({
        type: "chat_request",
        requestId: "r47",
        provider: { provider: providerId, model },
        messages: [{ role: "user", content: "hi" }],
      }));
      await waitFor(() => lines.some((line) => parseLine(line)?.type === "finish"));

      expect(rounds).toBe(costs.length);
      const reply = lines.map(parseLine).filter((message) => message?.requestId === "r47");
      expect(reply.filter((message) => message?.type === "usage")).toStrictEqual([{
        type: "usage",
        requestId: "r47",
        inputTokens: inputTokens * rounds,
        outputTokens: outputTokens * rounds,
        cost: expectedCost,
        model,
      }]);
      expect(reply.slice(-2).map((message) => message?.type)).toEqual(["usage", "finish"]);
    } finally {
      agent.stop();
    }
  });

  it("진행 중 취소: cancel_stream 전송 시 종결 줄 도착 및 이후 줄 차단", async () => {
    // 시험이 쥔 약속: 시험은 이 약속을 일부러 풀지 않는다.
    const gatePromise = new Promise<void>(() => {});

    const controlledProvider: ProviderPort = {
      async *chat(
        _config: ProviderConfig,
        _messages: readonly ChatMessage[],
        opts: ProviderChatOpts,
      ): AsyncIterable<ProviderChunk> {
        if (opts.signal?.aborted) return;
        yield { kind: "text", text: "partial" };

        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          const onAbort = () => {
            opts.signal?.removeEventListener("abort", onAbort);
            resolve();
          };
          opts.signal?.addEventListener("abort", onAbort);
          gatePromise.then(() => {
            opts.signal?.removeEventListener("abort", onAbort);
            resolve();
          });
        });

        if (opts.signal?.aborted) return;
      },
    };

    const agent = startBrowserAgent({
      port: port1,
      diag: { log: () => {}, debug: () => {} },
      provider: controlledProvider,
    });

    port2.postMessage(JSON.stringify({
      type: "chat_request",
      requestId: "c1",
      provider: { provider: "controlled", model: "m" },
      messages: [{ role: "user", content: "start stream" }],
    }));

    // partial text 수신 확인
    await waitFor(
      () => lines.some((l) => {
        const m = parseLine(l);
        return m?.requestId === "c1" && m?.type === "text" && m?.text === "partial";
      }),
      2000,
      "c1 partial text",
    );

    // cancel_stream 전송
    port2.postMessage(JSON.stringify({
      type: "cancel_stream",
      requestId: "c1",
    }));

    // 2초 안에 종결 줄 도착 (finish 또는 error(message: "cancelled"))
    await waitFor(
      () => {
        const c1Msgs = lines.map(parseLine).filter((m) => m?.requestId === "c1");
        return c1Msgs.some(
          (m) => m?.type === "finish" || (m?.type === "error" && m?.message === "cancelled"),
        );
      },
      2000,
      "c1 terminal line",
    );

    const c1Lines = lines.filter((l) => parseLine(l)?.requestId === "c1");
    const c1Parsed = c1Lines.map(parseLine);
    const terminalLines = c1Parsed.filter(
      (m) => m?.type === "finish" || (m?.type === "error" && m?.message === "cancelled"),
    );
    expect(terminalLines.length).toBe(1);

    const unexpectedErrors = c1Parsed.filter(
      (m) => m?.type === "error" && m?.message !== "cancelled",
    );
    expect(unexpectedErrors).toEqual([]);

    // 종결 줄 뒤 300ms 동안 c1 줄 추가 수신 없음
    const countAtTerminal = c1Lines.length;
    await sleep(300);
    const countAfter300ms = lines.filter((l) => parseLine(l)?.requestId === "c1").length;
    expect(countAfter300ms).toBe(countAtTerminal);

    agent.stop();
  });

  it("진행 중 정지: partial 수신 후 stop() 시 late 텍스트 및 finish 모두 차단", async () => {
    let releaseGate: () => void = () => {};
    const gatePromise = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });

    const controlledProvider: ProviderPort = {
      async *chat(
        _config: ProviderConfig,
        _messages: readonly ChatMessage[],
        opts: ProviderChatOpts,
      ): AsyncIterable<ProviderChunk> {
        if (opts.signal?.aborted) return;
        yield { kind: "text", text: "partial" };

        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve();
            return;
          }
          const onAbort = () => {
            opts.signal?.removeEventListener("abort", onAbort);
            resolve();
          };
          opts.signal?.addEventListener("abort", onAbort);
          gatePromise.then(() => {
            opts.signal?.removeEventListener("abort", onAbort);
            resolve();
          });
        });

        if (opts.signal?.aborted) return;
        yield { kind: "text", text: "late" };
        yield { kind: "finish" };
      },
    };

    const agent = startBrowserAgent({
      port: port1,
      diag: { log: () => {}, debug: () => {} },
      provider: controlledProvider,
    });

    port2.postMessage(JSON.stringify({
      type: "chat_request",
      requestId: "s1",
      provider: { provider: "controlled", model: "m" },
      messages: [{ role: "user", content: "start stream" }],
    }));

    await waitFor(
      () => lines.some((l) => {
        const m = parseLine(l);
        return m?.requestId === "s1" && m?.type === "text" && m?.text === "partial";
      }),
      2000,
      "s1 partial text",
    );

    const countBeforeStop = lines.length;
    agent.stop();

    // 시험이 약속을 풀어 late 및 finish 내보냄 유도
    releaseGate();

    await sleep(500);

    // 정지 뒤 500ms 동안 어떤 줄도 포트로 오지 않아야 함
    expect(lines.length).toBe(countBeforeStop);
    const s1LateOrFinish = lines.map(parseLine).filter(
      (m) => m?.text === "late" || (m?.requestId === "s1" && m?.type === "finish"),
    );
    expect(s1LateOrFinish).toEqual([]);
  });
});

describe("browser-agent 워크스페이스 포트 (FE-16)", () => {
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
      if (typeof ev.data === "string") {
        lines.push(ev.data);
      }
    };

    port2.addEventListener("message", onMessage);
    port2.start();
  });

  afterEach(() => {
    port2.removeEventListener("message", onMessage);
    port1.close();
    port2.close();
  });

  async function waitFor(
    predicate: () => boolean,
    timeoutMs = 2000,
    desc = "condition",
  ): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (predicate()) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(
      `Timeout waiting for ${desc} within ${timeoutMs}ms. Received lines: ${JSON.stringify(lines)}`,
    );
  }

  interface FakeEntry {
    type: "file" | "dir";
    content?: string;
    entries?: readonly WorkspaceDirent[];
  }

  function createFakeFs(initialConfig?: string): {
    fs: PersonaFsRead & WorkspaceFsRead;
    updateConfig: (content: string) => void;
  } {
    const table: Record<string, FakeEntry> = {
      "/adk/naia-settings/config.json": {
        type: "file",
        content:
          initialConfig ??
          JSON.stringify({
            agentName: "루미",
            speechStyle: "casual",
            persona: "You are 루미, an AI companion. FE16-PERSONA-MARK",
          }),
      },
      "/adk/AGENTS.md": { type: "file", content: "# AGENTS\n" },
      "/adk/projects": {
        type: "dir",
        entries: [
          { name: "proj-a", isDirectory: () => true },
          { name: "note.txt", isDirectory: () => false },
          { name: ".git", isDirectory: () => true },
        ],
      },
      "/adk/projects/proj-a": { type: "dir" },
      "/adk/projects/note.txt": { type: "file", content: "" },
      "/adk/projects/.git": { type: "dir" },
    };

    const fs: PersonaFsRead & WorkspaceFsRead = {
      existsSync(p: string): boolean {
        return Object.prototype.hasOwnProperty.call(table, p);
      },
      readFileSync(p: string, _encoding: "utf8"): string {
        const entry = table[p];
        if (entry && entry.type === "file" && typeof entry.content === "string") {
          return entry.content;
        }
        throw new Error(`File not found: ${p}`);
      },
      readdirSync(p: string, _opts: { withFileTypes: true }): readonly WorkspaceDirent[] {
        const entry = table[p];
        if (entry && entry.type === "dir" && entry.entries) {
          return entry.entries;
        }
        return [];
      },
    };

    return {
      fs,
      updateConfig(content: string): void {
        table["/adk/naia-settings/config.json"] = {
          type: "file",
          content,
        };
      },
    };
  }

  function createRecordingProvider(recordedPrompts: (string | undefined)[]): ProviderPort {
    return {
      async *chat(
        _config: ProviderConfig,
        _messages: readonly ChatMessage[],
        opts: ProviderChatOpts,
      ): AsyncIterable<ProviderChunk> {
        recordedPrompts.push(opts.systemPrompt);
        yield { kind: "text", text: "ok" };
        yield { kind: "finish" };
      },
    };
  }

  it("두 포트를 넘기면 systemPrompt 에 페르소나와 워크스페이스가 들어간다", async () => {
    const { fs } = createFakeFs();
    const recordedPrompts: (string | undefined)[] = [];
    const provider = createRecordingProvider(recordedPrompts);

    const agent = startBrowserAgent({
      port: port1,
      provider,
      diag: { log: () => {}, debug: () => {} },
      personaSource: makePersonaSourceStore({ fs, adkPath: "/adk" }),
      workspaceContext: makeWorkspaceContextStore({ fs, adkPath: "/adk", cwd: "/adk" }),
    });

    port2.postMessage(JSON.stringify({
      type: "chat_request",
      requestId: "w1",
      provider: { provider: "fake", model: "m" },
      messages: [{ role: "user", content: "hi" }],
    }));

    await waitFor(
      () => lines.some((l) => parseLine(l)?.requestId === "w1" && parseLine(l)?.type === "finish"),
      2000,
      "w1 finish",
    );

    expect(recordedPrompts.length).toBe(1);
    const sp = recordedPrompts[0];
    expect(sp).toBeDefined();
    expect(sp).toContain("FE16-PERSONA-MARK");
    expect(sp).toContain("루미");
    expect(sp).toContain("Workspace root: /adk");
    expect(sp).toContain("Entrypoint: AGENTS.md");
    expect(sp).toContain("Projects (1): proj-a");

    const personaMarkIdx = sp!.indexOf("FE16-PERSONA-MARK");
    const workspaceIdx = sp!.indexOf("## Workspace");
    expect(personaMarkIdx).toBeGreaterThanOrEqual(0);
    expect(workspaceIdx).toBeGreaterThanOrEqual(0);
    expect(personaMarkIdx).toBeLessThan(workspaceIdx);

    agent.stop();
  });

  it("페르소나를 바꾸면 다음 턴에 반영된다", async () => {
    const { fs, updateConfig } = createFakeFs();
    const recordedPrompts: (string | undefined)[] = [];
    const provider = createRecordingProvider(recordedPrompts);

    const agent = startBrowserAgent({
      port: port1,
      provider,
      diag: { log: () => {}, debug: () => {} },
      personaSource: makePersonaSourceStore({ fs, adkPath: "/adk" }),
      workspaceContext: makeWorkspaceContextStore({ fs, adkPath: "/adk", cwd: "/adk" }),
    });

    // 턴 1: 시험 1의 상태
    port2.postMessage(JSON.stringify({
      type: "chat_request",
      requestId: "w2-1",
      provider: { provider: "fake", model: "m" },
      messages: [{ role: "user", content: "turn 1" }],
    }));

    await waitFor(
      () => lines.some((l) => parseLine(l)?.requestId === "w2-1" && parseLine(l)?.type === "finish"),
      2000,
      "w2-1 finish",
    );

    expect(recordedPrompts.length).toBe(1);
    expect(recordedPrompts[0]).toContain("FE16-PERSONA-MARK");

    // 가짜 fs 의 config.json 을 FE16-PERSONA-MARK-2 로 바꿈
    updateConfig(JSON.stringify({
      agentName: "루미",
      speechStyle: "casual",
      persona: "You are 루미, an AI companion. FE16-PERSONA-MARK-2",
    }));

    // 두 번째 chat_request (동일 agent 인스턴스, 다시 띄우지 않음)
    port2.postMessage(JSON.stringify({
      type: "chat_request",
      requestId: "w2-2",
      provider: { provider: "fake", model: "m" },
      messages: [{ role: "user", content: "turn 2" }],
    }));

    await waitFor(
      () => lines.some((l) => parseLine(l)?.requestId === "w2-2" && parseLine(l)?.type === "finish"),
      2000,
      "w2-2 finish",
    );

    expect(recordedPrompts.length).toBe(2);
    expect(recordedPrompts[1]).toBeDefined();
    expect(recordedPrompts[1]).toContain("FE16-PERSONA-MARK-2");

    agent.stop();
  });

  it("포트가 없으면 systemPrompt 가 없다", async () => {
    const recordedPrompts: (string | undefined)[] = [];
    const provider = createRecordingProvider(recordedPrompts);

    const agent = startBrowserAgent({
      port: port1,
      provider,
      diag: { log: () => {}, debug: () => {} },
    });

    port2.postMessage(JSON.stringify({
      type: "chat_request",
      requestId: "w3",
      provider: { provider: "fake", model: "m" },
      messages: [{ role: "user", content: "hi" }],
    }));

    await waitFor(
      () => lines.some((l) => parseLine(l)?.requestId === "w3" && parseLine(l)?.type === "finish"),
      2000,
      "w3 finish",
    );

    expect(recordedPrompts.length).toBe(1);
    expect(recordedPrompts[0]).toBeUndefined();

    agent.stop();
  });

  it("이름만 바꾸면 지금은 본문 이름이 바뀌지 않는다(현행 동작 고정)", async () => {
    const { fs } = createFakeFs(
      JSON.stringify({
        agentName: "루미",
        speechStyle: "casual",
        persona: "You are Naia, an AI companion. Speak casually and warmly.",
      }),
    );
    const recordedPrompts: (string | undefined)[] = [];
    const provider = createRecordingProvider(recordedPrompts);

    const agent = startBrowserAgent({
      port: port1,
      provider,
      diag: { log: () => {}, debug: () => {} },
      personaSource: makePersonaSourceStore({ fs, adkPath: "/adk" }),
      workspaceContext: makeWorkspaceContextStore({ fs, adkPath: "/adk", cwd: "/adk" }),
    });

    port2.postMessage(JSON.stringify({
      type: "chat_request",
      requestId: "w4",
      provider: { provider: "fake", model: "m" },
      messages: [{ role: "user", content: "hi" }],
    }));

    await waitFor(
      () => lines.some((l) => parseLine(l)?.requestId === "w4" && parseLine(l)?.type === "finish"),
      2000,
      "w4 finish",
    );

    expect(recordedPrompts.length).toBe(1);
    const sp = recordedPrompts[0];
    expect(sp).toBeDefined();
    expect(sp).toContain("You are Naia, an AI companion.");
    expect(sp).not.toContain("루미");

    agent.stop();
  });

  it("WO13A-I WebLLM 엔진과 browser-read-tools 를 엮은 브라우저 에이전트 도구 호출 루프", async () => {
    let engineCallCount = 0;
    const engineRequests: WebLLMChatRequest[] = [];

    const fakeEngine: WebLLMEngineLike = {
      chat: {
        completions: {
          create: async (req) => {
            engineCallCount++;
            engineRequests.push(req);
            return (async function* () {
              if (engineCallCount === 1) {
                yield {
                  choices: [
                    {
                      delta: {
                        content: '<tool_call>{"name":"read_file","arguments":{"path":"AGENTS.md"}}</tool_call>',
                      },
                      finish_reason: null,
                    },
                  ],
                };
              } else {
                yield {
                  choices: [
                    {
                      delta: {
                        content: "저장소 이름은 naia-adk 입니다.",
                      },
                      finish_reason: null,
                    },
                  ],
                };
              }
            })();
          },
        },
      },
      interruptGenerate() {},
    };

    const readTextCalls: string[][] = [];
    const fakeFs: BrowserReadFs = {
      async stat(segments) {
        if (segments.length === 1 && segments[0] === "AGENTS.md") {
          return { kind: "file", size: 10 };
        }
        return null;
      },
      async list() {
        return [];
      },
      async readText(segments) {
        readTextCalls.push([...segments]);
        if (segments.length === 1 && segments[0] === "AGENTS.md") {
          return "# naia-adk";
        }
        throw new Error("not found");
      },
    };

    const provider = makeWebLLMProvider({
      getEngine: async () => fakeEngine,
      model: "test-model",
      toolNames: BROWSER_READ_TOOL_NAMES,
    });

    const toolExecutor = makeBrowserReadTools({ fs: fakeFs });

    const agent = startBrowserAgent({
      port: port1,
      provider,
      toolExecutor,
      diag: { log: () => {}, debug: () => {} },
    });

    port2.postMessage(
      JSON.stringify({
        type: "chat_request",
        requestId: "wo13a-req",
        provider: { provider: "webllm", model: "test-model" },
        enableTools: true,
        messages: [{ role: "user", content: "AGENTS.md 읽어줘" }],
      }),
    );

    await waitFor(
      () => lines.some((l) => parseLine(l)?.requestId === "wo13a-req" && parseLine(l)?.type === "finish"),
      3000,
      "wo13a-req finish",
    );

    // 1. 가짜 fs 의 readText 가 정확히 한 번 ["AGENTS.md"] 로 불림
    expect(readTextCalls).toEqual([["AGENTS.md"]]);

    // 2. 가짜 엔진이 받은 요청이 정확히 둘
    expect(engineRequests.length).toBe(2);

    // 3. 둘째 요청 메시지 가운데 <tool_response> 와 # naia-adk 가 든 사용자 메시지가 있음
    const secondReqMessages = engineRequests[1]!.messages;
    const toolRespMsg = secondReqMessages.find(
      (m) => m.role === "user" && m.content.includes("<tool_response>") && m.content.includes("# naia-adk"),
    );
    expect(toolRespMsg).toBeDefined();

    // 4. 바깥으로 나간 최종 글에 naia-adk 입니다 가 있음
    const outTexts = lines
      .map(parseLine)
      .filter((m) => m?.requestId === "wo13a-req" && m?.type === "text")
      .map((m) => String(m?.text ?? ""))
      .join("");
    expect(outTexts).toContain("naia-adk 입니다");

    // 5. 승인 요청이 나가지 않는다
    const approvalRequests = lines
      .map(parseLine)
      .filter(
        (m) =>
          m?.requestId === "wo13a-req" &&
          (m?.type === "gatewayApprovalRequest" ||
            m?.type === "gateway_approval_request" ||
            m?.type === "approval_request"),
      );
    expect(approvalRequests.length).toBe(0);

    agent.stop();
  });

  it("WO13C-A7 integration WebLLM list_dir 후 경로를 그대로 쓴 read_file 및 최종 응답 흐름", async () => {
    let engineCallCount = 0;
    const engineRequests: WebLLMChatRequest[] = [];

    const fakeEngine: WebLLMEngineLike = {
      chat: {
        completions: {
          create: async (req) => {
            engineCallCount++;
            engineRequests.push(req);
            return (async function* () {
              if (engineCallCount === 1) {
                yield {
                  choices: [
                    {
                      delta: {
                        content: '<tool_call>{"name":"list_dir","arguments":{"path":"notes"}}</tool_call>',
                      },
                      finish_reason: null,
                    },
                  ],
                };
              } else if (engineCallCount === 2) {
                let extractedPath = "";
                for (const m of req.messages) {
                  const match = m.content.match(/<tool_response>[\s\S]*?f\s+([^\s\n\r]+)[\s\S]*?<\/tool_response>/);
                  if (match && match[1]) {
                    extractedPath = match[1];
                    break;
                  }
                }
                yield {
                  choices: [
                    {
                      delta: {
                        content: `<tool_call>{"name":"read_file","arguments":{"path":"${extractedPath}"}}</tool_call>`,
                      },
                      finish_reason: null,
                    },
                  ],
                };
              } else {
                yield {
                  choices: [
                    {
                      delta: {
                        content: "notes/hello.md 파일 내용은 hello world 입니다.",
                      },
                      finish_reason: null,
                    },
                  ],
                };
              }
            })();
          },
        },
      },
      interruptGenerate() {},
    };

    const readTextCalls: string[][] = [];
    const fakeFs: BrowserReadFs = {
      async stat(segments) {
        if (segments.length === 1 && segments[0] === "notes") {
          return { kind: "directory" };
        }
        if (segments.length === 2 && segments[0] === "notes" && segments[1] === "hello.md") {
          return { kind: "file", size: 11 };
        }
        return null;
      },
      async list(segments) {
        if (segments.length === 1 && segments[0] === "notes") {
          return [{ name: "hello.md", kind: "file" }];
        }
        return [];
      },
      async readText(segments) {
        readTextCalls.push([...segments]);
        if (segments.length === 2 && segments[0] === "notes" && segments[1] === "hello.md") {
          return "hello world";
        }
        throw new Error("not found");
      },
    };

    const provider = makeWebLLMProvider({
      getEngine: async () => fakeEngine,
      model: "test-model",
      toolNames: BROWSER_READ_TOOL_NAMES,
    });

    const toolExecutor = makeBrowserReadTools({ fs: fakeFs });

    const agent = startBrowserAgent({
      port: port1,
      provider,
      toolExecutor,
      diag: { log: () => {}, debug: () => {} },
    });

    port2.postMessage(
      JSON.stringify({
        type: "chat_request",
        requestId: "wo13c-req",
        provider: { provider: "webllm", model: "test-model" },
        enableTools: true,
        messages: [{ role: "user", content: "notes 디렉토리 확인해줘" }],
      }),
    );

    await waitFor(
      () => lines.some((l) => parseLine(l)?.requestId === "wo13c-req" && parseLine(l)?.type === "finish"),
      3000,
      "wo13c-req finish",
    );

    // 1. 총 3회 엔진 호출 확인
    expect(engineRequests.length).toBe(3);

    // 2. 둘째 회차 엔진 입력의 <tool_response> 안에 f notes/hello.md 가 있음
    const secondReqMessages = engineRequests[1]!.messages;
    const firstToolResp = secondReqMessages.find(
      (m) => m.content.includes("<tool_response>") && m.content.includes("f notes/hello.md"),
    );
    expect(firstToolResp).toBeDefined();

    // 3. 셋째 회차 엔진 입력의 <tool_response> 안에 read_file 결과(hello world)가 있고 오류가 아님
    const thirdReqMessages = engineRequests[2]!.messages;
    const secondToolResp = thirdReqMessages.find(
      (m) => m.content.includes("<tool_response>") && m.content.includes("hello world"),
    );
    expect(secondToolResp).toBeDefined();
    expect(secondToolResp?.content).not.toContain("error");
    expect(secondToolResp?.content).not.toContain("not found");
    expect(secondToolResp?.content).not.toContain("denied");

    // 4. fs readText 가 ["notes", "hello.md"] 로 호출됨
    expect(readTextCalls).toEqual([["notes", "hello.md"]]);

    // 5. 최종 응답 문자열에 내용 포함
    const outTexts = lines
      .map(parseLine)
      .filter((m) => m?.requestId === "wo13c-req" && m?.type === "text")
      .map((m) => String(m?.text ?? ""))
      .join("");
    expect(outTexts).toContain("notes/hello.md 파일 내용은 hello world 입니다.");

    agent.stop();
  });

  it("WO13D-I1 history-without-think 가짜 엔진 1회차 tool_call 생각 블록과 2회차 답 생각 블록이 히스토리 및 셸 이벤트에 누출되지 않음", async () => {
    let engineCallCount = 0;
    const engineRequests: WebLLMChatRequest[] = [];

    const fakeEngine: WebLLMEngineLike = {
      chat: {
        completions: {
          create: async (req) => {
            engineCallCount++;
            engineRequests.push(req);
            return (async function* () {
              if (engineCallCount === 1) {
                yield {
                  choices: [
                    {
                      delta: {
                        content:
                          '<think>\n\n</think>\n\n<tool_call>\n{"name":"read_file","arguments":{"path":"AGENTS.md"}}\n</tool_call>',
                      },
                      finish_reason: null,
                    },
                  ],
                };
              } else {
                yield {
                  choices: [
                    {
                      delta: {
                        content: "<think>\n\n</think>\n\n답",
                      },
                      finish_reason: null,
                    },
                  ],
                };
              }
            })();
          },
        },
      },
      interruptGenerate() {},
    };

    const fakeFs: BrowserReadFs = {
      async stat(segments) {
        if (segments.length === 1 && segments[0] === "AGENTS.md") {
          return { kind: "file", size: 10 };
        }
        return null;
      },
      async list() {
        return [{ name: "AGENTS.md", kind: "file" }];
      },
      async readText(segments) {
        if (segments.length === 1 && segments[0] === "AGENTS.md") {
          return "file content";
        }
        throw new Error("not found");
      },
    };

    const provider = makeWebLLMProvider({
      getEngine: async () => fakeEngine,
      model: "test-model",
      toolNames: BROWSER_READ_TOOL_NAMES,
    });

    const toolExecutor = makeBrowserReadTools({ fs: fakeFs });

    const agent = startBrowserAgent({
      port: port1,
      provider,
      toolExecutor,
      diag: { log: () => {}, debug: () => {} },
    });

    port2.postMessage(
      JSON.stringify({
        type: "chat_request",
        requestId: "wo13d-req",
        provider: { provider: "webllm", model: "test-model" },
        enableTools: true,
        messages: [{ role: "user", content: "AGENTS.md 읽어줘" }],
      }),
    );

    await waitFor(
      () => lines.some((l) => parseLine(l)?.requestId === "wo13d-req" && parseLine(l)?.type === "finish"),
      3000,
      "wo13d-req finish",
    );

    expect(engineRequests.length).toBe(2);

    // 2회차 엔진 입력의 모든 메시지 content에 <think>와 </think>가 없다
    const secondReqMessages = engineRequests[1]!.messages;
    for (const m of secondReqMessages) {
      expect(m.content).not.toContain("<think>");
      expect(m.content).not.toContain("</think>");
    }

    // 셸로 나간 이벤트에도 그 글자가 없다
    for (const l of lines) {
      expect(l).not.toContain("<think>");
      expect(l).not.toContain("</think>");
    }

    const outTexts = lines
      .map(parseLine)
      .filter((m) => m?.requestId === "wo13d-req" && m?.type === "text")
      .map((m) => String(m?.text ?? ""))
      .join("");
    expect(outTexts).toContain("답");

    agent.stop();
  });

  it("startBrowserAgent는 conversation 주입을 wireAgentUC1에 전달하고 makeBudgetedConversation을 re-export한다", async () => {
    expect(typeof makeBudgetedConversation).toBe("function");

    const receivedByProvider: ChatMessage[][] = [];
    const fakeProvider: ProviderPort = {
      async *chat(_config: ProviderConfig, messages: ChatMessage[], _opts?: ProviderChatOpts): AsyncIterable<ProviderChunk> {
        receivedByProvider.push(messages);
        yield { kind: "text", text: "ok" };
        yield { kind: "finish" };
      },
    };

    const inner = makeBudgetedConversation({ maxTokens: 50 });
    let assembleCalls = 0;
    const customConversation: ConversationPort = {
      assemble(input) {
        assembleCalls++;
        return inner.assemble(input);
      },
    };

    const agent = startBrowserAgent({
      port: port1,
      provider: fakeProvider,
      conversation: customConversation,
      diag: { log: () => {}, debug: () => {} },
    });

    const bigOld = "x".repeat(400);
    port2.postMessage(
      JSON.stringify({
        type: "chat_request",
        requestId: "conv-inject-req",
        provider: { provider: "fake", model: "test" },
        messages: [
          { role: "user", content: bigOld },
          { role: "assistant", content: bigOld },
          { role: "user", content: "최신 질문" },
        ],
      }),
    );

    await waitFor(
      () => lines.some((l) => parseLine(l)?.requestId === "conv-inject-req" && parseLine(l)?.type === "finish"),
      3000,
      "conv-inject-req finish",
    );

    expect(assembleCalls).toBeGreaterThanOrEqual(1);
    expect(receivedByProvider).toHaveLength(1);
    expect(receivedByProvider[0]!.length).toBeLessThan(3);
    expect(receivedByProvider[0]!.at(-1)?.content).toBe("최신 질문");

    agent.stop();
  });
});
