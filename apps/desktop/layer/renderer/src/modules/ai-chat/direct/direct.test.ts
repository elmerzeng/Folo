import type { DirectProviderSettings } from "@follow/shared/settings/interface"
import type { UIMessageChunk } from "ai"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type { BizUIMessage } from "../store/types"
import { resolveDirectProviderConfig } from "./config"
import { buildDirectChatMessages, buildDirectSystemPrompt } from "./messages"
import { streamDirectChat } from "./stream"

const mocks = vi.hoisted(() => ({
  getEntry: vi.fn(),
  getFeedById: vi.fn(),
}))

vi.mock("@follow/store/entry/getter", () => ({ getEntry: mocks.getEntry }))
vi.mock("@follow/store/feed/getter", () => ({ getFeedById: mocks.getFeedById }))

const baseConfig: DirectProviderSettings = {
  enabled: true,
  provider: "openai",
  apiKey: "sk-test",
  model: "gpt-4.1-mini",
  baseURL: "",
  disableThinkingForSummary: false,
}

const makeMessage = (
  id: string,
  role: "user" | "assistant",
  parts: BizUIMessage["parts"],
): BizUIMessage => ({
  id,
  role,
  parts,
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
})

const userMessage = (text: string, blocks: unknown[] = []) =>
  makeMessage("u1", "user", [
    ...(blocks.length > 0
      ? [{ type: "data-block" as const, data: blocks as never }]
      : [{ type: "data-block" as const, data: [] as never }]),
    { type: "data-rich-text", data: { state: "{}", text } },
  ])

const sseResponse = (events: string[], status = 200) => {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events) {
        controller.enqueue(encoder.encode(event))
      }
      controller.close()
    },
  })
  return new Response(stream, {
    status,
    headers: { "Content-Type": "text/event-stream" },
  })
}

const collectChunks = async (stream: ReadableStream<UIMessageChunk>) => {
  const chunks: UIMessageChunk[] = []
  const reader = stream.getReader()
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
  }
  return chunks
}

const createFetch = (
  response: Response | (() => Response),
): { fetchImpl: typeof fetch; calls: { url: string; init?: RequestInit }[] } => {
  const calls: { url: string; init?: RequestInit }[] = []
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init })
    return typeof response === "function" ? response() : response
  }) as typeof fetch
  return { fetchImpl, calls }
}

describe("resolveDirectProviderConfig", () => {
  it("uses the provider default base URL when none is set", () => {
    expect(resolveDirectProviderConfig(baseConfig)).toEqual({
      provider: "openai",
      protocol: "openai",
      apiKey: "sk-test",
      model: "gpt-4.1-mini",
      baseURL: "https://api.openai.com/v1",
    })
  })

  it("trims values and strips trailing slashes", () => {
    const resolved = resolveDirectProviderConfig({
      ...baseConfig,
      provider: "custom",
      apiKey: "  sk-custom ",
      model: " llama3 ",
      baseURL: "http://localhost:11434/v1/",
    })
    expect(resolved.baseURL).toBe("http://localhost:11434/v1")
    expect(resolved.apiKey).toBe("sk-custom")
    expect(resolved.model).toBe("llama3")
  })

  it("rejects incomplete configs", () => {
    expect(() => resolveDirectProviderConfig({ ...baseConfig, enabled: false })).toThrow()
    expect(() => resolveDirectProviderConfig({ ...baseConfig, apiKey: "" })).toThrow(/API key/)
    expect(() => resolveDirectProviderConfig({ ...baseConfig, model: " " })).toThrow(/model/)
    expect(() =>
      resolveDirectProviderConfig({ ...baseConfig, provider: "custom", baseURL: "" }),
    ).toThrow(/base URL/)
  })
})

describe("buildDirectChatMessages", () => {
  beforeEach(() => {
    mocks.getEntry.mockReset()
    mocks.getFeedById.mockReset()
  })

  it("keeps text history and resolves context blocks", () => {
    mocks.getEntry.mockReturnValue({
      id: "entry-1",
      title: "Entry title",
      url: "https://example.com/post",
      author: "Author",
      content: "Entry content",
      feedId: "feed-1",
    })
    mocks.getFeedById.mockReturnValue({ title: "Feed title" })

    const messages = [
      userMessage("Summarize this", [{ type: "mainEntry", id: "mainEntry", value: "entry-1" }]),
      makeMessage("a1", "assistant", [{ type: "text", text: "Here is a summary." }]),
      userMessage("Go deeper"),
    ]

    const result = buildDirectChatMessages(messages, buildDirectSystemPrompt("Be brief"))

    expect(result[0]).toEqual({
      role: "system",
      content: expect.stringContaining("Be brief"),
    })
    expect(result[1]?.role).toBe("user")
    expect(result[1]?.content).toContain("<context>")
    expect(result[1]?.content).toContain("Entry title")
    expect(result[1]?.content).toContain("Feed title")
    expect(result[1]?.content).toContain("Summarize this")
    expect(result[2]).toEqual({ role: "assistant", content: "Here is a summary." })
    expect(result[3]).toEqual({ role: "user", content: "Go deeper" })
  })

  it("starts with a user turn and merges consecutive messages", () => {
    const messages = [
      makeMessage("a0", "assistant", [{ type: "text", text: "stray" }]),
      userMessage("first"),
      userMessage("second"),
    ]
    const result = buildDirectChatMessages(messages, "system")
    expect(result).toEqual([
      { role: "system", content: "system" },
      { role: "user", content: expect.stringContaining("first\n\n") },
    ])
    expect(result[1]?.content).toContain("second")
  })
})

describe("streamDirectChat", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("streams an OpenAI-compatible response with reasoning and usage", async () => {
    const { fetchImpl, calls } = createFetch(() =>
      sseResponse([
        'data: {"choices":[{"delta":{"reasoning_content":"thinking"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":" world"}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}\n\n',
        "data: [DONE]\n\n",
      ]),
    )

    const chunks = await collectChunks(
      streamDirectChat({
        config: baseConfig,
        messages: [userMessage("Hi")],
        systemPrompt: "system",
        fetchImpl,
      }),
    )

    expect(calls[0]?.url).toBe("https://api.openai.com/v1/chat/completions")
    expect((calls[0]?.init?.headers as Record<string, string>).Authorization).toBe("Bearer sk-test")
    const body = JSON.parse(String(calls[0]?.init?.body)) as {
      model: string
      stream: boolean
      messages: { role: string; content: string }[]
    }
    expect(body.model).toBe("gpt-4.1-mini")
    expect(body.stream).toBe(true)
    expect(body.messages[0]?.role).toBe("system")

    const reasoning = chunks.filter(
      (chunk) => chunk.type === "reasoning-start" || chunk.type === "reasoning-delta",
    )
    expect(reasoning.length).toBe(2)
    expect(
      chunks
        .filter(
          (chunk): chunk is Extract<UIMessageChunk, { type: "text-delta" }> =>
            chunk.type === "text-delta",
        )
        .map((chunk) => chunk.delta)
        .join(""),
    ).toBe("Hello world")

    const finish = chunks.find(
      (chunk): chunk is Extract<UIMessageChunk, { type: "finish" }> => chunk.type === "finish",
    )
    expect(finish?.finishReason).toBe("stop")
    expect(finish?.messageMetadata).toMatchObject({
      modelUsed: "gpt-4.1-mini",
      provider: "openai",
      providerType: "byok",
      totalTokens: 15,
      contextTokens: 10,
      outputTokens: 5,
    })
  })

  it("streams an Anthropic response", async () => {
    const { fetchImpl, calls } = createFetch(() =>
      sseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":7}}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","content_block":{"type":"text"}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hello"}}\n\n',
        'event: content_block_stop\ndata: {"type":"content_block_stop"}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ]),
    )

    const chunks = await collectChunks(
      streamDirectChat({
        config: { ...baseConfig, provider: "anthropic", model: "claude-sonnet-4-5" },
        messages: [userMessage("Hi")],
        systemPrompt: "system",
        fetchImpl,
      }),
    )

    expect(calls[0]?.url).toBe("https://api.anthropic.com/v1/messages")
    expect((calls[0]?.init?.headers as Record<string, string>)["x-api-key"]).toBe("sk-test")
    expect(
      chunks
        .filter(
          (chunk): chunk is Extract<UIMessageChunk, { type: "text-delta" }> =>
            chunk.type === "text-delta",
        )
        .map((chunk) => chunk.delta)
        .join(""),
    ).toBe("Hello")
    const finish = chunks.find(
      (chunk): chunk is Extract<UIMessageChunk, { type: "finish" }> => chunk.type === "finish",
    )
    expect(finish?.messageMetadata).toMatchObject({
      provider: "anthropic",
      totalTokens: 10,
      contextTokens: 7,
      outputTokens: 3,
    })
  })

  it("streams a Google Gemini response", async () => {
    const { fetchImpl, calls } = createFetch(() =>
      sseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"Hi","thought":false}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":4,"candidatesTokenCount":2,"totalTokenCount":6}}\n\n',
      ]),
    )

    const chunks = await collectChunks(
      streamDirectChat({
        config: { ...baseConfig, provider: "google", model: "gemini-2.5-flash" },
        messages: [userMessage("Hi")],
        systemPrompt: "system",
        fetchImpl,
      }),
    )

    expect(calls[0]?.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
    )
    expect(calls[0]?.init?.headers).toMatchObject({ "x-goog-api-key": "sk-test" })
    const finish = chunks.find(
      (chunk): chunk is Extract<UIMessageChunk, { type: "finish" }> => chunk.type === "finish",
    )
    expect(finish?.messageMetadata).toMatchObject({ totalTokens: 6, provider: "google" })
  })

  it("sends disable-thinking options for summaries and retries without them on rejection", async () => {
    const bodies: Record<string, unknown>[] = []
    let calls = 0
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      calls++
      if (calls === 1) {
        return new Response(JSON.stringify({ error: { message: "Unknown parameter" } }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        })
      }
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
        "data: [DONE]\n\n",
      ])
    }) as typeof fetch

    const chunks = await collectChunks(
      streamDirectChat({
        config: {
          ...baseConfig,
          provider: "custom",
          baseURL: "http://localhost:11434/v1",
          disableThinkingForSummary: true,
        },
        messages: [userMessage("Hi")],
        systemPrompt: "system",
        fetchImpl,
        disableThinking: true,
      }),
    )

    expect(bodies[0]).toMatchObject({
      thinking: false,
      chat_template_kwargs: { enable_thinking: false },
      reasoning_effort: "none",
    })
    expect(bodies[1]).not.toHaveProperty("thinking")
    expect(bodies[1]).not.toHaveProperty("chat_template_kwargs")
    expect(bodies[1]).not.toHaveProperty("reasoning_effort")
    expect(
      chunks.find(
        (chunk): chunk is Extract<UIMessageChunk, { type: "error" }> => chunk.type === "error",
      ),
    ).toBeUndefined()
  })

  it("sends provider-specific disable-thinking options for OpenRouter and Gemini", async () => {
    const openRouterBodies: Record<string, unknown>[] = []
    const openRouterFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      openRouterBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return sseResponse(["data: [DONE]\n\n"])
    }) as typeof fetch
    await collectChunks(
      streamDirectChat({
        config: { ...baseConfig, provider: "openrouter", model: "openai/gpt-4o-mini" },
        messages: [userMessage("Hi")],
        systemPrompt: "system",
        fetchImpl: openRouterFetch,
        disableThinking: true,
      }),
    )
    expect(openRouterBodies[0]).toMatchObject({ reasoning: { enabled: false } })

    const geminiBodies: Record<string, unknown>[] = []
    const geminiFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      geminiBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return sseResponse(["data: [DONE]\n\n"])
    }) as typeof fetch
    await collectChunks(
      streamDirectChat({
        config: { ...baseConfig, provider: "google", model: "gemini-2.5-flash" },
        messages: [userMessage("Hi")],
        systemPrompt: "system",
        fetchImpl: geminiFetch,
        disableThinking: true,
      }),
    )
    expect(geminiBodies[0]).toMatchObject({
      generationConfig: { thinkingConfig: { thinkingBudget: 0 } },
    })
  })

  it("emits an error chunk for provider failures", async () => {
    const { fetchImpl } = createFetch(
      () =>
        new Response(JSON.stringify({ error: { message: "Invalid API key" } }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        }),
    )

    const chunks = await collectChunks(
      streamDirectChat({
        config: baseConfig,
        messages: [userMessage("Hi")],
        systemPrompt: "system",
        fetchImpl,
      }),
    )

    const errorChunk = chunks.find(
      (chunk): chunk is Extract<UIMessageChunk, { type: "error" }> => chunk.type === "error",
    )
    expect(errorChunk?.errorText).toContain("401")
    expect(errorChunk?.errorText).toContain("Invalid API key")
  })

  it("calls fetch with the global object as its receiver", async () => {
    const nativeLikeFetch = function (this: unknown) {
      if (this !== globalThis) {
        throw new TypeError("Illegal invocation")
      }
      return Promise.resolve(
        sseResponse([
          'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
          "data: [DONE]\n\n",
        ]),
      )
    } as typeof fetch

    const chunks = await collectChunks(
      streamDirectChat({
        config: baseConfig,
        messages: [userMessage("Hi")],
        systemPrompt: "system",
        fetchImpl: nativeLikeFetch,
      }),
    )

    const errorChunk = chunks.find(
      (chunk): chunk is Extract<UIMessageChunk, { type: "error" }> => chunk.type === "error",
    )
    expect(errorChunk).toBeUndefined()
    expect(
      chunks
        .filter(
          (chunk): chunk is Extract<UIMessageChunk, { type: "text-delta" }> =>
            chunk.type === "text-delta",
        )
        .map((chunk) => chunk.delta)
        .join(""),
    ).toBe("ok")
  })

  it("emits an error chunk when the config is incomplete", async () => {
    const { fetchImpl, calls } = createFetch(() => sseResponse([]))
    const chunks = await collectChunks(
      streamDirectChat({
        config: { ...baseConfig, apiKey: "" },
        messages: [userMessage("Hi")],
        systemPrompt: "system",
        fetchImpl,
      }),
    )
    expect(calls).toHaveLength(0)
    const errorChunk = chunks.find(
      (chunk): chunk is Extract<UIMessageChunk, { type: "error" }> => chunk.type === "error",
    )
    expect(errorChunk?.errorText).toMatch(/API key/)
  })
})
