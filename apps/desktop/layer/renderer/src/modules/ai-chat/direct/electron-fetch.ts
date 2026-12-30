type DirectFetchEventPayload =
  | { requestId: string; type: "chunk"; data?: Uint8Array }
  | { requestId: string; type: "done" }
  | { requestId: string; type: "error"; error?: string }

interface DirectFetchResponseMeta {
  status: number
  statusText: string
  headers: [string, string][]
}

const toBytes = (data: unknown): Uint8Array => {
  if (data instanceof Uint8Array) return data
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (Array.isArray(data)) return Uint8Array.from(data as number[])
  if (data && typeof data === "object" && "byteLength" in data) {
    return new Uint8Array(data as unknown as ArrayBuffer)
  }
  return new Uint8Array()
}

const createRequestId = () => `${Date.now()}-${Math.random().toString(36).slice(2)}`

const getRequestUrl = (input: RequestInfo | URL) => {
  if (typeof input === "string") return input
  if (input instanceof URL) return input.href
  return input.url
}

const getRequestMethod = (input: RequestInfo | URL, init?: RequestInit) => {
  if (init?.method) return init.method
  if (typeof input === "object" && "method" in input && typeof input.method === "string") {
    return input.method
  }
  return "GET"
}

/**
 * A fetch implementation that sends the request through the Electron main process, where the
 * Chromium network stack is not bound by the renderer's CORS policy. Providers that do not allow
 * the app origin can still be called. Outside Electron this is the normal browser fetch.
 */
export const createDirectFetch = (): typeof fetch => {
  const ipcRenderer = window.electron?.ipcRenderer
  if (!ipcRenderer) {
    return globalThis.fetch.bind(globalThis)
  }

  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const requestId = createRequestId()
    const url = getRequestUrl(input)
    const method = getRequestMethod(input, init)
    const headers: Record<string, string> = {}
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => {
        headers[key] = value
      })
    }
    const body = typeof init?.body === "string" ? init.body : undefined

    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null
    let streamClosed = false
    let terminal: { type: "done" } | { type: "error"; error: string } | null = null
    const queued: Uint8Array[] = []

    let unsubscribe: (() => void) | undefined
    const cleanup = () => {
      unsubscribe?.()
      unsubscribe = undefined
    }

    const closeWithTerminal = () => {
      if (!terminal || !streamController || streamClosed) return
      streamClosed = true
      if (terminal.type === "done") {
        streamController.close()
      } else {
        streamController.error(new Error(terminal.error))
      }
      cleanup()
    }

    unsubscribe = ipcRenderer.on("ai-fetch:event", (_event, payload: DirectFetchEventPayload) => {
      if (payload.requestId !== requestId) return
      if (payload.type === "chunk") {
        const chunk = toBytes(payload.data)
        if (chunk.byteLength === 0) return
        if (streamController && !streamClosed) {
          streamController.enqueue(chunk)
        } else {
          queued.push(chunk)
        }
        return
      }
      terminal =
        payload.type === "done"
          ? { type: "done" }
          : { type: "error", error: payload.error ?? "Request failed" }
      closeWithTerminal()
    })

    const onAbort = () => {
      ipcRenderer.send("ai-fetch:abort", { requestId })
    }
    if (init?.signal) {
      if (init.signal.aborted) {
        cleanup()
        throw new DOMException("Aborted", "AbortError")
      }
      init.signal.addEventListener("abort", onAbort, { once: true })
    }

    try {
      const meta = (await ipcRenderer.invoke("ai-fetch:start", {
        requestId,
        url,
        method,
        headers,
        body,
      })) as DirectFetchResponseMeta

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller
          for (const chunk of queued.splice(0)) {
            controller.enqueue(chunk)
          }
          closeWithTerminal()
        },
        cancel() {
          streamClosed = true
          ipcRenderer.send("ai-fetch:abort", { requestId })
          cleanup()
        },
      })

      return new Response(stream, {
        status: meta.status,
        statusText: meta.statusText,
        headers: meta.headers,
      })
    } catch (error) {
      cleanup()
      throw error
    } finally {
      init?.signal?.removeEventListener("abort", onAbort)
    }
  }) as typeof fetch
}
