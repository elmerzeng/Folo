import { getEntry } from "@follow/store/entry/getter"
import { getFeedById } from "@follow/store/feed/getter"

import type { AIChatContextBlock, BizUIMessage } from "../store/types"
import { isDataBlockPart } from "../utils/extractor"

export type DirectChatRole = "system" | "user" | "assistant"

export interface DirectChatMessage {
  role: DirectChatRole
  content: string
}

const DEFAULT_SYSTEM_PROMPT =
  "You are Folo AI, the assistant built into the Folo feed reader. Answer in the same language as the user's message. Use Markdown when it helps."

const ENTRY_CONTENT_LIMIT = 6000

export const buildDirectSystemPrompt = (personalizePrompt?: string) => {
  const extra = personalizePrompt?.trim()
  return extra
    ? `${DEFAULT_SYSTEM_PROMPT}\n\nUser preferences and context:\n${extra}`
    : DEFAULT_SYSTEM_PROMPT
}

const getContextBlocks = (message: BizUIMessage): AIChatContextBlock[] => {
  const blocks: AIChatContextBlock[] = []
  for (const part of message.parts) {
    if (isDataBlockPart(part)) {
      blocks.push(...part.data)
    }
  }
  return blocks.filter((block) => !block.disabled)
}

const formatEntryBlock = (entryId: string): string => {
  const entry = getEntry(entryId)
  if (!entry) {
    return `Current entry ID: ${entryId}`
  }

  const feed = getFeedById(entry.feedId)
  const content = (entry.readabilityContent || entry.content || entry.description || "").slice(
    0,
    ENTRY_CONTENT_LIMIT,
  )
  const lines = [
    "Current entry:",
    `Title: ${entry.title ?? "Untitled"}`,
    entry.url ? `URL: ${entry.url}` : null,
    entry.author ? `Author: ${entry.author}` : null,
    feed?.title ? `Feed: ${feed.title}` : null,
    content ? `Content:\n${content}` : null,
  ].filter(Boolean)

  return lines.join("\n")
}

const formatContextBlocks = (blocks: AIChatContextBlock[]): string => {
  const lines: string[] = []

  for (const block of blocks) {
    switch (block.type) {
      case "mainEntry": {
        lines.push(formatEntryBlock(block.value))
        break
      }
      case "mainFeed": {
        const feedIds = block.value
          .split(",")
          .map((id) => id.trim())
          .filter(Boolean)
        const feedTitles = feedIds.map((id) => getFeedById(id)?.title).filter(Boolean)
        lines.push(
          `Current feed: ${feedTitles.length > 0 ? feedTitles.join(", ") : block.value || "All"}`,
        )
        break
      }
      case "mainView": {
        lines.push(`Current Folo view: ${block.value}`)
        break
      }
      case "unreadOnly": {
        lines.push("The timeline only shows unread entries.")
        break
      }
      case "fileAttachment": {
        const { attachment } = block
        const details = [
          `Attached file: ${attachment.name} (${attachment.type}${
            attachment.size ? `, ${attachment.size} bytes` : ""
          })`,
          attachment.serverUrl ? `URL: ${attachment.serverUrl}` : null,
        ].filter(Boolean)
        lines.push(details.join("\n"))
        break
      }
    }
  }

  return lines.join("\n\n")
}

const getUserMessageText = (message: BizUIMessage): string => {
  for (const part of message.parts) {
    if (part.type === "data-rich-text" && "data" in part) {
      const text = (part.data as { text?: string } | undefined)?.text
      if (text) return text
    }
  }

  return message.parts
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n")
}

const getAssistantMessageText = (message: BizUIMessage): string => {
  return message.parts
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n\n")
}

const pushMessage = (result: DirectChatMessage[], role: DirectChatRole, content: string) => {
  const trimmed = content.trim()
  if (!trimmed) return

  const previous = result.at(-1)
  if (previous && previous.role === role) {
    previous.content = `${previous.content}\n\n${trimmed}`
    return
  }

  result.push({ role, content: trimmed })
}

export const buildDirectChatMessages = (
  messages: BizUIMessage[],
  systemPrompt: string,
): DirectChatMessage[] => {
  const result: DirectChatMessage[] = []
  if (systemPrompt.trim()) {
    result.push({ role: "system", content: systemPrompt.trim() })
  }

  for (const message of messages) {
    if (message.role === "assistant") {
      const text = getAssistantMessageText(message)
      // Conversation history must start with a user turn for providers that require it
      if (result.every((item) => item.role === "system")) continue
      pushMessage(result, "assistant", text)
      continue
    }

    if (message.role === "user") {
      const text = getUserMessageText(message)
      const context = formatContextBlocks(getContextBlocks(message))
      const content = context ? `<context>\n${context}\n</context>\n\n${text}` : text
      pushMessage(result, "user", content)
    }
  }

  return result
}
