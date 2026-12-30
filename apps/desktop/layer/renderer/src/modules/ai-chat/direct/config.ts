import type { DirectProviderName, DirectProviderSettings } from "@follow/shared/settings/interface"

export type DirectProviderProtocol = "openai" | "anthropic" | "google"

export interface DirectProviderOption {
  value: DirectProviderName
  label: string
  protocol: DirectProviderProtocol
  defaultBaseURL: string
}

export const DIRECT_PROVIDER_OPTIONS: DirectProviderOption[] = [
  {
    value: "openai",
    label: "OpenAI",
    protocol: "openai",
    defaultBaseURL: "https://api.openai.com/v1",
  },
  {
    value: "openrouter",
    label: "OpenRouter",
    protocol: "openai",
    defaultBaseURL: "https://openrouter.ai/api/v1",
  },
  {
    value: "deepseek",
    label: "DeepSeek",
    protocol: "openai",
    defaultBaseURL: "https://api.deepseek.com/v1",
  },
  {
    value: "anthropic",
    label: "Anthropic",
    protocol: "anthropic",
    defaultBaseURL: "https://api.anthropic.com/v1",
  },
  {
    value: "google",
    label: "Google Gemini",
    protocol: "google",
    defaultBaseURL: "https://generativelanguage.googleapis.com/v1beta",
  },
  {
    value: "custom",
    label: "Custom (OpenAI-compatible)",
    protocol: "openai",
    defaultBaseURL: "",
  },
]

export const getDirectProviderOption = (provider: DirectProviderName): DirectProviderOption => {
  return (
    DIRECT_PROVIDER_OPTIONS.find((option) => option.value === provider) ??
    DIRECT_PROVIDER_OPTIONS[0]!
  )
}

export interface ResolvedDirectProviderConfig {
  provider: DirectProviderName
  protocol: DirectProviderProtocol
  apiKey: string
  model: string
  baseURL: string
}

export const resolveDirectProviderConfig = (
  config: DirectProviderSettings | null | undefined,
): ResolvedDirectProviderConfig => {
  if (!config?.enabled) {
    throw new Error("The direct provider is not enabled.")
  }

  const option = getDirectProviderOption(config.provider)
  const apiKey = config.apiKey?.trim()
  const model = config.model?.trim()
  const baseURL = (config.baseURL?.trim() || option.defaultBaseURL).replace(/\/+$/, "")

  if (!apiKey) {
    throw new Error("Add an API key for the direct provider in Settings → AI.")
  }

  if (!model) {
    throw new Error("Add a model name for the direct provider in Settings → AI.")
  }

  if (!baseURL) {
    throw new Error("Add a base URL for the custom direct provider in Settings → AI.")
  }

  return {
    provider: option.value,
    protocol: option.protocol,
    apiKey,
    model,
    baseURL,
  }
}
