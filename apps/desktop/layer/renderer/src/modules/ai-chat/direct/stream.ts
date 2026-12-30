import type { DirectProviderSettings } from "@follow/shared/settings/interface"
import type { FinishReason, UIMessageChunk } from "ai"
import { nanoid } from "nanoid"

import type { BizUIMessage, BizUIMetadata } from "../store/types"
import type { ResolvedDirectProviderConfig } from "./config"
import { resolveDirectProviderConfig } from "./config"
import { createDirectFetch } from "./electron-fetch"
import type { DirectChatMessage } from "./messages"
import { buildDirectChatMessages } from "./messages"

export interface StreamDirectChatOptions {
  config: DirectProviderSettings
  messages: BizUIMessage[]
  systemPrompt: string
  abortSignal?: AbortSignal
  onChunk?: (chunk: UIMessageChunk) => void
  fetchImpl?: typeof fetch
  /** Ask the provider to skip reasoning/thinking tokens, when it supports that */
  disableThinking?: boolean
}

interface DirectUsage {
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
  reasoningTokens?: number
  cachedInputTokens?: number
}

interface StreamState {
  finishReason: FinishReason
  usage: DirectUsage
}

class ChunkWriter {
  private closed = false
  private textId: string | null = null
  private reasoningId: string | null = null

  constructor(
    private controller: ReadableStreamDefaultController<UIMessageChunk>,
    private onChunk?: (chunk: UIMessageChunk) => void,
  ) {}

  send(chunk: UIMessageChunk) {
    if (this.closed) return
    try {
      this.onChunk?.(chunk)
      this.controller.enqueue(chunk)
    } catch {
      this.closed = true
    }
  }

  endText() {
    if (!this.textId) return
    this.send({ type: "text-end", id: this.textId })
    this.textId = null
  }

  endReasoning() {
    if (!this.reasoningId) return
    this.send({ type: "reasoning-end", id: this.reasoningId })
    this.reasoningId = null
  }

  text(delta: string) {
    if (!delta) return
    this.endReasoning()
    if (!this.textId) {
      this.textId = nanoid()
      this.send({ type: "text-start", id: this.textId })
    }
    this.send({ type: "text-delta", id: this.textId, delta })
  }

  reasoning(delta: string) {
    if (!delta) return
    this.endText()
    if (!this.reasoningId) {
      this.reasoningId = nanoid()
      this.send({ type: "reasoning-start", id: this.reasoningId })
    }
    this.send({ type: "reasoning-delta", id: this.reasoningId, delta })
  }

  finish(finishReason: FinishReason, messageMetadata: BizUIMetadata) {
    this.endText()
    this.endReasoning()
    this.send({ type: "finish", finishReason, messageMetadata })
    this.close()
  }

  fail(errorText: string) {
    this.endText()
    this.endReasoning()
    this.send({ type: "error", errorText })
    this.close()
  }

  close() {
    if (this.closed) return
    this.closed = true
    try {
      this.controller.close()
    } catch {
      // The stream was already cancelled
    }
  }
}

const isAbortError = (error: unknown) =>
  error instanceof Error &&
  (error.name === "AbortError" || error.message === "This operation was aborted")

const getErrorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error))

const joinEndpoint = (baseURL: string, path: string) => {
  return `${baseURL.replace(/\/+$/, "")}${path}`
}

const throwIfNotOk = async (response: Response) => {
  if (response.ok) return

  let message = `Request failed with status ${response.status}`
  try {
    const body = await response.text()
    if (body) {
      try {
        const json = JSON.parse(body) as {
          error?: { message?: string } | string
          message?: string
        }
        const providerMessage =
          typeof json.error === "string"
            ? json.error
            : (json.error?.message ?? json.message ?? body.slice(0, 500))
        message = `${message}: ${providerMessage}`
      } catch {
        message = `${message}: ${body.slice(0, 500)}`
      }
    }
  } catch {
    // Keep the status-only message when the body cannot be read
  }

  throw new Error(message)
}

const dispatchSSEBlock = (block: string, onData: (data: string) => void) => {
  const dataLines: string[] = []
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).replace(/^ /, ""))
    }
  }
  if (dataLines.length === 0) return

  const data = dataLines.join("\n").trim()
  if (!data || data === "[DONE]") return
  onData(data)
}

const consumeSSE = async (response: Response, onData: (data: string) => void) => {
  if (!response.body) {
    throw new Error("The provider returned an empty response.")
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const separator = /\r?\n\r?\n/
  let buffer = ""

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break

      buffer += decoder.decode(value, { stream: true })
      let match = separator.exec(buffer)
      while (match) {
        const block = buffer.slice(0, match.index)
        buffer = buffer.slice(match.index + match[0].length)
        dispatchSSEBlock(block, onData)
        match = separator.exec(buffer)
      }
    }

    buffer += decoder.decode()
    if (buffer.trim()) {
      dispatchSSEBlock(buffer, onData)
    }
  } finally {
    reader.releaseLock()
  }
}

const mapOpenAIFinishReason = (reason: string | null | undefined): FinishReason => {
  switch (reason) {
    case "stop":
      return "stop"
    case "length":
      return "length"
    case "content_filter":
      return "content-filter"
    case "tool_calls":
    case "function_call":
      return "tool-calls"
    default:
      return reason ? "other" : "stop"
  }
}

const mapAnthropicFinishReason = (reason: string | null | undefined): FinishReason => {
  switch (reason) {
    case "end_turn":
    case "stop_sequence":
      return "stop"
    case "max_tokens":
      return "length"
    case "refusal":
      return "content-filter"
    case "tool_use":
      return "tool-calls"
    default:
      return reason ? "other" : "stop"
  }
}

const mapGoogleFinishReason = (reason: string | null | undefined): FinishReason => {
  switch (reason) {
    case "STOP":
      return "stop"
    case "MAX_TOKENS":
      return "length"
    case "SAFETY":
    case "RECITATION":
    case "BLOCKLIST":
    case "PROHIBITED_CONTENT":
    case "SPII":
      return "content-filter"
    default:
      return reason ? "other" : "stop"
  }
}

const toProviderMessages = (messages: DirectChatMessage[]) => {
  return messages.map(({ role, content }) => ({ role, content }))
}

const updateOpenAIUsage = (usage: DirectUsage, rawUsage: unknown) => {
  if (!rawUsage || typeof rawUsage !== "object") return
  const data = rawUsage as {
    prompt_tokens?: number
    completion_tokens?: number
    total_tokens?: number
    prompt_cache_hit_tokens?: number
    completion_tokens_details?: { reasoning_tokens?: number }
    prompt_tokens_details?: { cached_tokens?: number }
  }

  if (typeof data.prompt_tokens === "number") usage.inputTokens = data.prompt_tokens
  if (typeof data.completion_tokens === "number") usage.outputTokens = data.completion_tokens
  if (typeof data.total_tokens === "number") usage.totalTokens = data.total_tokens
  if (typeof data.completion_tokens_details?.reasoning_tokens === "number") {
    usage.reasoningTokens = data.completion_tokens_details.reasoning_tokens
  }
  const cachedTokens = data.prompt_tokens_details?.cached_tokens ?? data.prompt_cache_hit_tokens
  if (typeof cachedTokens === "number") usage.cachedInputTokens = cachedTokens
}

const getDisableThinkingBody = (
  provider: ResolvedDirectProviderConfig["provider"],
  model: string,
): Record<string, unknown> => {
  switch (provider) {
    case "openrouter":
      return { reasoning: { enabled: false } }
    case "openai":
      return /^(?:o\d|gpt-5)/i.test(model) ? { reasoning_effort: "none" } : {}
    case "custom":
      return {
        thinking: false,
        chat_template_kwargs: { enable_thinking: false },
        reasoning_effort: "none",
      }
    default:
      return {}
  }
}

const streamOpenAICompatible = async (
  resolved: ResolvedDirectProviderConfig,
  messages: DirectChatMessage[],
  writer: ChunkWriter,
  state: StreamState,
  options: { fetchImpl: typeof fetch; abortSignal?: AbortSignal; disableThinking?: boolean },
) => {
  const body: Record<string, unknown> = {
    model: resolved.model,
    messages: toProviderMessages(messages),
    stream: true,
  }
  if (resolved.provider !== "custom") {
    body.stream_options = { include_usage: true }
  }

  const thinkingBody = options.disableThinking
    ? getDisableThinkingBody(resolved.provider, resolved.model)
    : {}
  const hasThinkingBody = Object.keys(thinkingBody).length > 0

  const { fetchImpl, abortSignal } = options
  const url = joinEndpoint(resolved.baseURL, "/chat/completions")
  const request = (requestBody: Record<string, unknown>) =>
    fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${resolved.apiKey}`,
      },
      body: JSON.stringify(requestBody),
      signal: abortSignal,
    })

  let response = await request(hasThinkingBody ? { ...body, ...thinkingBody } : body)
  if (!response.ok && hasThinkingBody && (response.status === 400 || response.status === 422)) {
    // Some gateways reject provider options they do not know, so try once without them
    response = await request(body)
  }
  await throwIfNotOk(response)

  await consumeSSE(response, (raw) => {
    const json = JSON.parse(raw) as {
      error?: { message?: string } | string
      choices?: {
        delta?: {
          content?: unknown
          reasoning_content?: unknown
          reasoning?: unknown
        }
        finish_reason?: string | null
      }[]
      usage?: unknown
    }

    if (json.error) {
      const message = typeof json.error === "string" ? json.error : json.error.message
      throw new Error(message || "The provider returned an error.")
    }

    const choice = json.choices?.[0]
    const delta = choice?.delta
    if (delta) {
      const reasoning = delta.reasoning_content ?? delta.reasoning
      if (typeof reasoning === "string") writer.reasoning(reasoning)
      if (typeof delta.content === "string") writer.text(delta.content)
    }
    if (choice?.finish_reason) {
      state.finishReason = mapOpenAIFinishReason(choice.finish_reason)
    }
    updateOpenAIUsage(state.usage, json.usage)
  })
}

const streamAnthropic = async (
  resolved: ResolvedDirectProviderConfig,
  messages: DirectChatMessage[],
  writer: ChunkWriter,
  state: StreamState,
  options: { fetchImpl: typeof fetch; abortSignal?: AbortSignal; disableThinking?: boolean },
) => {
  // Extended thinking is opt-in on Anthropic, so these requests never enable it
  const systemMessage = messages.find((message) => message.role === "system")?.content
  const providerMessages = messages
    .filter((message) => message.role !== "system")
    .map((message) => ({
      role: (message.role === "assistant" ? "assistant" : "user") as "assistant" | "user",
      content: message.content,
    }))

  const { fetchImpl, abortSignal } = options
  const response = await fetchImpl(joinEndpoint(resolved.baseURL, "/messages"), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": resolved.apiKey,
      "anthropic-version": "2023-06-01",
      // Required for calls made from a browser-like environment such as the Electron renderer
      "anthropic-dangerous-direct-browser-access": "true",
    },
    body: JSON.stringify({
      model: resolved.model,
      max_tokens: 4096,
      stream: true,
      ...(systemMessage ? { system: systemMessage } : {}),
      messages: providerMessages,
    }),
    signal: abortSignal,
  })
  await throwIfNotOk(response)

  await consumeSSE(response, (raw) => {
    const event = JSON.parse(raw) as {
      type?: string
      error?: { message?: string }
      message?: { usage?: { input_tokens?: number } }
      delta?: {
        type?: string
        text?: string
        thinking?: string
        stop_reason?: string | null
      }
      usage?: { input_tokens?: number; output_tokens?: number }
      content_block?: { type?: string }
    }

    switch (event.type) {
      case "message_start": {
        const inputTokens = event.message?.usage?.input_tokens
        if (typeof inputTokens === "number") state.usage.inputTokens = inputTokens
        break
      }
      case "content_block_delta": {
        if (event.delta?.type === "text_delta" && typeof event.delta.text === "string") {
          writer.text(event.delta.text)
        } else if (
          event.delta?.type === "thinking_delta" &&
          typeof event.delta.thinking === "string"
        ) {
          writer.reasoning(event.delta.thinking)
        }
        break
      }
      case "content_block_stop": {
        writer.endText()
        writer.endReasoning()
        break
      }
      case "message_delta": {
        if (event.delta?.stop_reason) {
          state.finishReason = mapAnthropicFinishReason(event.delta.stop_reason)
        }
        if (typeof event.usage?.input_tokens === "number") {
          state.usage.inputTokens = event.usage.input_tokens
        }
        if (typeof event.usage?.output_tokens === "number") {
          state.usage.outputTokens = event.usage.output_tokens
        }
        break
      }
      case "error": {
        throw new Error(event.error?.message || "The provider returned an error.")
      }
    }
  })
}

const streamGoogle = async (
  resolved: ResolvedDirectProviderConfig,
  messages: DirectChatMessage[],
  writer: ChunkWriter,
  state: StreamState,
  options: { fetchImpl: typeof fetch; abortSignal?: AbortSignal; disableThinking?: boolean },
) => {
  const systemMessage = messages.find((message) => message.role === "system")?.content
  const contents = messages
    .filter((message) => message.role !== "system")
    .map((message) => ({
      role: message.role === "assistant" ? "model" : "user",
      parts: [{ text: message.content }],
    }))

  const url = `${joinEndpoint(
    resolved.baseURL,
    `/models/${encodeURIComponent(resolved.model)}:streamGenerateContent`,
  )}?alt=sse`

  const body: Record<string, unknown> = {
    contents,
    ...(systemMessage ? { systemInstruction: { parts: [{ text: systemMessage }] } } : {}),
  }
  const shouldDisableThinking = !!options.disableThinking && /^gemini-2\.5/i.test(resolved.model)
  if (shouldDisableThinking) {
    body.generationConfig = { thinkingConfig: { thinkingBudget: 0 } }
  }

  const { fetchImpl, abortSignal } = options
  const request = (requestBody: Record<string, unknown>) =>
    fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": resolved.apiKey,
      },
      body: JSON.stringify(requestBody),
      signal: abortSignal,
    })

  let response = await request(body)
  if (
    !response.ok &&
    shouldDisableThinking &&
    (response.status === 400 || response.status === 422)
  ) {
    const fallbackBody = { ...body }
    delete fallbackBody.generationConfig
    response = await request(fallbackBody)
  }
  await throwIfNotOk(response)

  await consumeSSE(response, (raw) => {
    const json = JSON.parse(raw) as {
      error?: { message?: string }
      candidates?: {
        content?: { parts?: { text?: string; thought?: boolean }[] }
        finishReason?: string
      }[]
      usageMetadata?: {
        promptTokenCount?: number
        candidatesTokenCount?: number
        totalTokenCount?: number
        thoughtsTokenCount?: number
        cachedContentTokenCount?: number
      }
    }

    if (json.error?.message) {
      throw new Error(json.error.message)
    }

    const candidate = json.candidates?.[0]
    for (const part of candidate?.content?.parts ?? []) {
      if (typeof part.text !== "string") continue
      if (part.thought) {
        writer.reasoning(part.text)
      } else {
        writer.text(part.text)
      }
    }
    if (candidate?.finishReason) {
      state.finishReason = mapGoogleFinishReason(candidate.finishReason)
    }

    const usageMetadata = json.usageMetadata
    if (usageMetadata) {
      if (typeof usageMetadata.promptTokenCount === "number") {
        state.usage.inputTokens = usageMetadata.promptTokenCount
      }
      if (typeof usageMetadata.candidatesTokenCount === "number") {
        state.usage.outputTokens = usageMetadata.candidatesTokenCount
      }
      if (typeof usageMetadata.totalTokenCount === "number") {
        state.usage.totalTokens = usageMetadata.totalTokenCount
      }
      if (typeof usageMetadata.thoughtsTokenCount === "number") {
        state.usage.reasoningTokens = usageMetadata.thoughtsTokenCount
      }
      if (typeof usageMetadata.cachedContentTokenCount === "number") {
        state.usage.cachedInputTokens = usageMetadata.cachedContentTokenCount
      }
    }
  })
}

const buildMessageMetadata = (
  resolved: ResolvedDirectProviderConfig,
  startedAt: number,
  usage: DirectUsage,
): BizUIMetadata => {
  const totalTokens =
    usage.totalTokens ??
    (usage.inputTokens !== undefined || usage.outputTokens !== undefined
      ? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0)
      : undefined)

  return {
    finishTime: new Date().toISOString(),
    duration: Date.now() - startedAt,
    modelUsed: resolved.model,
    provider: resolved.provider,
    providerType: "byok",
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(usage.inputTokens !== undefined ? { contextTokens: usage.inputTokens } : {}),
    ...(usage.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
    ...(usage.reasoningTokens !== undefined ? { reasoningTokens: usage.reasoningTokens } : {}),
    ...(usage.cachedInputTokens !== undefined
      ? { cachedInputTokens: usage.cachedInputTokens }
      : {}),
  }
}

export const streamDirectChat = (
  options: StreamDirectChatOptions,
): ReadableStream<UIMessageChunk> => {
  // Detached from the window, `fetch` throws "Illegal invocation"; keep it bound to the global.
  // In Electron the default goes through the main process, which is not subject to CORS.
  const fetchImpl = options.fetchImpl ? options.fetchImpl.bind(globalThis) : createDirectFetch()

  return new ReadableStream<UIMessageChunk>({
    async start(controller) {
      const writer = new ChunkWriter(controller, options.onChunk)
      const startedAt = Date.now()

      try {
        const resolved = resolveDirectProviderConfig(options.config)
        const chatMessages = buildDirectChatMessages(options.messages, options.systemPrompt)
        const state: StreamState = { finishReason: "stop", usage: {} }

        writer.send({ type: "start" })

        const requestOptions = {
          fetchImpl,
          abortSignal: options.abortSignal,
          disableThinking: options.disableThinking,
        }
        switch (resolved.protocol) {
          case "anthropic": {
            await streamAnthropic(resolved, chatMessages, writer, state, requestOptions)
            break
          }
          case "google": {
            await streamGoogle(resolved, chatMessages, writer, state, requestOptions)
            break
          }
          default: {
            await streamOpenAICompatible(resolved, chatMessages, writer, state, requestOptions)
          }
        }

        writer.finish(state.finishReason, buildMessageMetadata(resolved, startedAt, state.usage))
      } catch (error) {
        if (options.abortSignal?.aborted || isAbortError(error)) {
          writer.close()
          return
        }
        writer.fail(getErrorMessage(error))
      }
    },
  })
}
