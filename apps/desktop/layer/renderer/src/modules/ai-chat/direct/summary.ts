import { ACTION_LANGUAGE_MAP } from "@follow/shared/language"
import { getEntry } from "@follow/store/entry/getter"
import type { SummaryRequestParams } from "@follow/store/summary/store"
import { setSummaryRequestOverride } from "@follow/store/summary/store"
import { parseHtml } from "@follow/utils/html"

import { getAISettings } from "~/atoms/settings/ai"

import type { BizUIMessage } from "../store/types"
import { streamDirectChat } from "./stream"

const SUMMARY_SYSTEM_PROMPT =
  "You are Folo AI, an assistant inside the Folo feed reader. You write clear, faithful summaries of articles."

const SUMMARY_CONTENT_LIMIT = 12000

const toPlainText = (content: string) => {
  const trimmed = content.trim()
  if (!trimmed || !/<\/?[a-z][^>]*>/i.test(trimmed)) {
    return trimmed
  }

  try {
    return parseHtml(trimmed).toText().trim()
  } catch {
    return trimmed
  }
}

export const buildSummaryPrompt = ({
  title,
  url,
  author,
  content,
  languageLabel,
}: {
  title?: string | null
  url?: string | null
  author?: string | null
  content: string
  languageLabel: string
}) => {
  const details = [
    title ? `Title: ${title}` : null,
    url ? `URL: ${url}` : null,
    author ? `Author: ${author}` : null,
    `Content:\n${content}`,
  ]
    .filter(Boolean)
    .join("\n")

  return `Summarize the following article in ${languageLabel}. Keep it concise: a few short paragraphs or bullet points. Return only the summary in Markdown, with no preamble.\n\n${details}`
}

export const generateDirectSummary = async ({
  params,
  signal,
  onProgress,
}: {
  params: SummaryRequestParams
  signal?: AbortSignal
  onProgress?: (summary: string) => void
}): Promise<string | null> => {
  const { entryId, target, actionLanguage } = params
  const entry = getEntry(entryId)
  if (!entry) return null

  const aiSettings = getAISettings()
  const directProvider = aiSettings.directProvider
  if (!directProvider?.enabled) {
    return null
  }

  const rawContent =
    target === "readabilityContent"
      ? entry.readabilityContent || entry.content || entry.description || ""
      : entry.content || entry.readabilityContent || entry.description || ""
  const content = toPlainText(rawContent).slice(0, SUMMARY_CONTENT_LIMIT)
  if (!content) return null

  const languageLabel = ACTION_LANGUAGE_MAP[actionLanguage]?.label ?? actionLanguage
  const prompt = buildSummaryPrompt({
    title: entry.title,
    url: entry.url,
    author: entry.author,
    content,
    languageLabel,
  })

  const message: BizUIMessage = {
    id: "direct-summary",
    role: "user",
    parts: [{ type: "data-rich-text", data: { state: "{}", text: prompt } }],
    createdAt: new Date(),
  }

  const stream = streamDirectChat({
    config: directProvider,
    messages: [message],
    systemPrompt: SUMMARY_SYSTEM_PROMPT,
    abortSignal: signal,
    disableThinking: directProvider.disableThinkingForSummary,
  })

  const reader = stream.getReader()
  let text = ""
  let errorText: string | null = null
  let lastProgressAt = 0

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break

      if (value.type === "text-delta") {
        text += value.delta
        if (onProgress) {
          const now = Date.now()
          if (now - lastProgressAt >= 80) {
            lastProgressAt = now
            onProgress(text)
          }
        }
      } else if (value.type === "error") {
        errorText = value.errorText
      }
    }
  } finally {
    reader.releaseLock()
  }

  if (errorText) {
    throw new Error(errorText)
  }

  const summary = text.trim()
  return summary || null
}

let isRegistered = false

export const registerDirectSummaryProvider = () => {
  if (isRegistered) return
  isRegistered = true

  setSummaryRequestOverride(async (params, fallback, onProgress) => {
    const aiSettings = getAISettings()
    if (!aiSettings.directProvider?.enabled) {
      return fallback(params)
    }

    return generateDirectSummary({ params, onProgress })
  })
}
