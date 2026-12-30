import type { UIMessageChunk } from "ai"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { buildSummaryPrompt, generateDirectSummary, registerDirectSummaryProvider } from "./summary"

const mocks = vi.hoisted(() => ({
  getEntry: vi.fn(),
  getAISettings: vi.fn(),
  streamDirectChat: vi.fn(),
  setSummaryRequestOverride: vi.fn(),
}))

vi.mock("@follow/store/entry/getter", () => ({ getEntry: mocks.getEntry }))
vi.mock("@follow/store/summary/store", () => ({
  setSummaryRequestOverride: mocks.setSummaryRequestOverride,
}))
vi.mock("~/atoms/settings/ai", () => ({ getAISettings: mocks.getAISettings }))
vi.mock("@follow/utils/html", () => ({
  parseHtml: (html: string) => ({ toText: () => html.replace(/<[^>]+>/g, "") }),
}))
vi.mock("./stream", () => ({ streamDirectChat: mocks.streamDirectChat }))

const directProvider = {
  enabled: true,
  provider: "openai",
  apiKey: "sk-test",
  model: "gpt-4.1-mini",
  baseURL: "",
  disableThinkingForSummary: true,
}

const makeStream = (chunks: UIMessageChunk[]) =>
  new ReadableStream<UIMessageChunk>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk)
      }
      controller.close()
    },
  })

const entry = {
  id: "entry-1",
  title: "My Entry",
  url: "https://example.com/post",
  author: "Author",
  content: "<p>Hello article</p>",
  readabilityContent: "<p>Readable article</p>",
  description: "Description",
  feedId: "feed-1",
}

describe("direct summary", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getEntry.mockReturnValue(entry)
    mocks.getAISettings.mockReturnValue({ directProvider, personalizePrompt: "" })
  })

  it("builds a prompt with article details and language", () => {
    const prompt = buildSummaryPrompt({
      title: "My Entry",
      url: "https://example.com/post",
      author: "Author",
      content: "Article body",
      languageLabel: "English",
    })
    expect(prompt).toContain("Summarize the following article in English")
    expect(prompt).toContain("Title: My Entry")
    expect(prompt).toContain("URL: https://example.com/post")
    expect(prompt).toContain("Author: Author")
    expect(prompt).toContain("Article body")
  })

  it("generates a summary through the direct provider", async () => {
    mocks.streamDirectChat.mockReturnValue(
      makeStream([
        { type: "text-start", id: "1" },
        { type: "text-delta", id: "1", delta: "A short " },
        { type: "text-delta", id: "1", delta: "summary." },
        { type: "text-end", id: "1" },
      ]),
    )

    const summary = await generateDirectSummary({
      params: { entryId: "entry-1", target: "content", actionLanguage: "en" },
    })

    expect(summary).toBe("A short summary.")
    expect(mocks.streamDirectChat).toHaveBeenCalledOnce()
    const options = mocks.streamDirectChat.mock.calls[0]?.[0] as {
      config: typeof directProvider
      disableThinking?: boolean
      messages: { parts: { type: string; data?: { text?: string } }[] }[]
    }
    expect(options.config).toBe(directProvider)
    expect(options.disableThinking).toBe(true)
    const prompt = options.messages[0]?.parts.find((part) => part.type === "data-rich-text")?.data
      ?.text
    expect(prompt).toContain("Hello article")
    expect(prompt).toContain("in English")
  })

  it("uses readability content when asked for it", async () => {
    mocks.streamDirectChat.mockReturnValue(
      makeStream([{ type: "text-delta", id: "1", delta: "Readable summary" }]),
    )

    await generateDirectSummary({
      params: { entryId: "entry-1", target: "readabilityContent", actionLanguage: "ja" },
    })

    const options = mocks.streamDirectChat.mock.calls[0]?.[0] as {
      messages: { parts: { type: string; data?: { text?: string } }[] }[]
    }
    const prompt = options.messages[0]?.parts.find((part) => part.type === "data-rich-text")?.data
      ?.text
    expect(prompt).toContain("Readable article")
    expect(prompt).toContain("in Japanese")
  })

  it("throws the provider error so the summary card can show it", async () => {
    mocks.streamDirectChat.mockReturnValue(
      makeStream([{ type: "error", errorText: "Invalid API key" }]),
    )

    await expect(
      generateDirectSummary({
        params: { entryId: "entry-1", target: "content", actionLanguage: "en" },
      }),
    ).rejects.toThrow("Invalid API key")
  })

  it("returns null when direct mode is disabled", async () => {
    mocks.getAISettings.mockReturnValue({ directProvider: { ...directProvider, enabled: false } })

    await expect(
      generateDirectSummary({
        params: { entryId: "entry-1", target: "content", actionLanguage: "en" },
      }),
    ).resolves.toBeNull()
    expect(mocks.streamDirectChat).not.toHaveBeenCalled()
  })

  it("registers an override that falls back to the server when direct mode is off", async () => {
    registerDirectSummaryProvider()
    const override = mocks.setSummaryRequestOverride.mock.calls[0]?.[0] as (
      params: { entryId: string; target: "content"; actionLanguage: "en" },
      fallback: (params: unknown) => Promise<string | null>,
    ) => Promise<string | null>

    const params = { entryId: "entry-1", target: "content" as const, actionLanguage: "en" as const }
    const fallback = vi.fn(async () => "Server summary")
    mocks.getAISettings.mockReturnValue({ directProvider: { ...directProvider, enabled: false } })
    await expect(override(params, fallback)).resolves.toBe("Server summary")
    expect(fallback).toHaveBeenCalledWith(params)

    mocks.getAISettings.mockReturnValue({ directProvider, personalizePrompt: "" })
    mocks.streamDirectChat.mockReturnValue(
      makeStream([{ type: "text-delta", id: "1", delta: "Direct summary" }]),
    )
    await expect(override(params, fallback)).resolves.toBe("Direct summary")
    expect(fallback).toHaveBeenCalledTimes(1)
  })
})
