import { Button } from "@follow/components/ui/button/index.js"
import { Input } from "@follow/components/ui/input/index.js"
import { Label } from "@follow/components/ui/label/index.jsx"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@follow/components/ui/select/index.js"
import { Switch } from "@follow/components/ui/switch/index.jsx"
import type { DirectProviderName, DirectProviderSettings } from "@follow/shared/settings/interface"
import { useState } from "react"
import { useTranslation } from "react-i18next"
import { toast } from "sonner"

import { setAISetting, useAISettingKey } from "~/atoms/settings/ai"
import { DIRECT_PROVIDER_OPTIONS, getDirectProviderOption } from "~/modules/ai-chat/direct"

const EMPTY_DIRECT_PROVIDER: DirectProviderSettings = {
  enabled: false,
  provider: "openai",
  apiKey: "",
  model: "",
  baseURL: "",
  disableThinkingForSummary: false,
}

export const DirectProviderSection = () => {
  const { t } = useTranslation("ai")
  const stored = useAISettingKey("directProvider") ?? EMPTY_DIRECT_PROVIDER
  const [draft, setDraft] = useState<DirectProviderSettings>(() => ({
    ...EMPTY_DIRECT_PROVIDER,
    ...stored,
  }))
  const [isApiKeyMissing, setIsApiKeyMissing] = useState(false)
  const [isModelMissing, setIsModelMissing] = useState(false)
  const [isBaseURLMissing, setIsBaseURLMissing] = useState(false)
  const providerOption = getDirectProviderOption(draft.provider)

  const updateDraft = (updates: Partial<DirectProviderSettings>) => {
    setDraft((current) => ({ ...current, ...updates }))
  }

  const handleToggleEnabled = (enabled: boolean) => {
    updateDraft({ enabled })
    // Turning it off takes effect at once; turning it on waits for Save so an incomplete config
    // never replaces the server path by accident
    if (!enabled) {
      setAISetting("directProvider", { ...EMPTY_DIRECT_PROVIDER, ...stored, enabled: false })
    }
  }

  const handleSave = () => {
    const apiKey = draft.apiKey.trim()
    const model = draft.model.trim()
    const baseURL = draft.baseURL.trim()

    setIsApiKeyMissing(!apiKey)
    setIsModelMissing(!model)
    setIsBaseURLMissing(draft.provider === "custom" && !baseURL)

    if (!apiKey || !model || (draft.provider === "custom" && !baseURL)) {
      return
    }

    setAISetting("directProvider", {
      ...draft,
      apiKey,
      model,
      baseURL,
    })
    toast.success(t("direct_provider.saved"))
  }

  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <div className="space-y-1">
            <Label htmlFor="direct-provider-enabled" className="text-sm font-medium text-text">
              {t("direct_provider.enabled")}
            </Label>
            <div className="text-xs text-text-secondary">{t("direct_provider.description")}</div>
          </div>
          <Switch
            id="direct-provider-enabled"
            checked={draft.enabled}
            onCheckedChange={handleToggleEnabled}
          />
        </div>
      </div>

      {draft.enabled && (
        <div className="space-y-4 rounded-lg border border-border p-3">
          <div className="space-y-2">
            <Label htmlFor="direct-provider-provider">{t("direct_provider.form.provider")}</Label>
            <Select
              value={draft.provider}
              onValueChange={(value) => {
                updateDraft({ provider: value as DirectProviderName })
                setIsBaseURLMissing(false)
              }}
            >
              <SelectTrigger id="direct-provider-provider">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {DIRECT_PROVIDER_OPTIONS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="space-y-2">
            <Label htmlFor="direct-provider-model">{t("direct_provider.form.model")}</Label>
            <Input
              id="direct-provider-model"
              placeholder={t("direct_provider.form.model_placeholder")}
              value={draft.model}
              onChange={(event) => {
                setIsModelMissing(false)
                updateDraft({ model: event.target.value })
              }}
            />
            {isModelMissing && (
              <p className="text-xs text-red">{t("direct_provider.form.model_required")}</p>
            )}
            <p className="text-xs text-text-secondary">{t("direct_provider.form.model_help")}</p>
          </div>

          <div className="space-y-2">
            <Label htmlFor="direct-provider-base-url">{t("direct_provider.form.base_url")}</Label>
            <Input
              id="direct-provider-base-url"
              type="url"
              placeholder={providerOption.defaultBaseURL || "https://api.example.com/v1"}
              value={draft.baseURL}
              onChange={(event) => {
                setIsBaseURLMissing(false)
                updateDraft({ baseURL: event.target.value })
              }}
            />
            {isBaseURLMissing && (
              <p className="text-xs text-red">{t("direct_provider.form.base_url_required")}</p>
            )}
            <p className="text-xs text-text-secondary">{t("direct_provider.form.base_url_help")}</p>
          </div>

          <div className="space-y-2">
            <Label htmlFor="direct-provider-api-key">{t("direct_provider.form.api_key")}</Label>
            <Input
              id="direct-provider-api-key"
              type="password"
              aria-required
              aria-invalid={isApiKeyMissing}
              placeholder={t("direct_provider.form.api_key_placeholder")}
              value={draft.apiKey}
              onChange={(event) => {
                setIsApiKeyMissing(false)
                updateDraft({ apiKey: event.target.value })
              }}
            />
            {isApiKeyMissing && (
              <p className="text-xs text-red">{t("direct_provider.form.api_key_required")}</p>
            )}
            <p className="text-xs text-text-secondary">{t("direct_provider.form.api_key_help")}</p>
          </div>

          <div className="flex items-center justify-between gap-3">
            <div className="space-y-1">
              <Label
                htmlFor="direct-provider-disable-thinking"
                className="text-sm font-medium text-text"
              >
                {t("direct_provider.form.disable_thinking")}
              </Label>
              <div className="text-xs text-text-secondary">
                {t("direct_provider.form.disable_thinking_help")}
              </div>
            </div>
            <Switch
              id="direct-provider-disable-thinking"
              checked={draft.disableThinkingForSummary ?? false}
              onCheckedChange={(checked) => updateDraft({ disableThinkingForSummary: checked })}
            />
          </div>

          <div className="flex items-center justify-between gap-3">
            <p className="text-xs text-text-secondary">{t("direct_provider.local_only_note")}</p>
            <Button type="button" onClick={handleSave}>
              {t("words.save", { ns: "common" })}
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}
