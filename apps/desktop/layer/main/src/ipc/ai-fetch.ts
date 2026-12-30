import { ipcMain, net } from "electron"

interface DirectFetchStartPayload {
  requestId: string
  url: string
  method: string
  headers: Record<string, string>
  body?: string
}

interface DirectFetchEventPayload {
  requestId: string
  type: "chunk" | "done" | "error"
  data?: Uint8Array
  error?: string
}

const pendingRequests = new Map<string, AbortController>()

const isHttpUrl = (value: string) => {
  try {
    const url = new URL(value)
    return url.protocol === "http:" || url.protocol === "https:"
  } catch {
    return false
  }
}

const isStartPayload = (value: unknown): value is DirectFetchStartPayload => {
  if (!value || typeof value !== "object") return false
  const payload = value as Partial<DirectFetchStartPayload>
  return (
    typeof payload.requestId === "string" &&
    typeof payload.url === "string" &&
    typeof payload.method === "string" &&
    !!payload.headers &&
    typeof payload.headers === "object"
  )
}

/**
 * Lets the renderer call providers that do not allow the app's origin in CORS. The request runs
 * through Chromium's network stack in the main process, which is not subject to CORS, and its
 * body is forwarded back chunk by chunk.
 */
export const registerAiFetchIpc = () => {
  ipcMain.handle("ai-fetch:start", async (event, rawPayload: unknown) => {
    if (!isStartPayload(rawPayload)) {
      throw new Error("Invalid direct fetch request")
    }

    const payload = rawPayload
    if (!isHttpUrl(payload.url)) {
      throw new Error("Only http and https URLs are supported")
    }

    const controller = new AbortController()
    pendingRequests.set(payload.requestId, controller)
    const sender = event.sender
    const send = (message: Omit<DirectFetchEventPayload, "requestId">) => {
      if (sender.isDestroyed()) return
      sender.send("ai-fetch:event", { requestId: payload.requestId, ...message })
    }

    try {
      const response = await net.fetch(payload.url, {
        method: payload.method,
        headers: payload.headers,
        body: payload.body,
        signal: controller.signal,
      })

      void (async () => {
        try {
          const reader = response.body?.getReader()
          if (reader) {
            while (true) {
              const { done, value } = await reader.read()
              if (done) break
              if (value?.byteLength) {
                send({ type: "chunk", data: Uint8Array.from(value) })
              }
            }
          }
          send({ type: "done" })
        } catch (error) {
          if (controller.signal.aborted) {
            send({ type: "done" })
          } else {
            send({ type: "error", error: error instanceof Error ? error.message : String(error) })
          }
        } finally {
          pendingRequests.delete(payload.requestId)
        }
      })()

      const headers: [string, string][] = []
      response.headers.forEach((value, key) => {
        headers.push([key, value])
      })

      return {
        status: response.status,
        statusText: response.statusText,
        headers,
      }
    } catch (error) {
      pendingRequests.delete(payload.requestId)
      throw error instanceof Error ? error : new Error(String(error))
    }
  })

  ipcMain.on("ai-fetch:abort", (_event, payload: { requestId?: unknown } | undefined) => {
    if (typeof payload?.requestId !== "string") return
    pendingRequests.get(payload.requestId)?.abort()
  })
}
