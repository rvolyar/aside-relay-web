import { useCallback, useEffect, useRef, useState } from "react"
import { formatRequestError } from "./errors"
import { navigateRelay } from "./relayNavigation"
import { useAutoRefresh } from "./useAutoRefresh"
import { SESSION_CHANGE_EVENT } from "./ui"
import { cachedHistory, canPreloadHistory, rememberHistory, PRELOAD_CONVERSATIONS, PRELOAD_TAIL, type CachedHistory } from "./conversationCache"
import {
  isRecord,
  parseChatMessage,
  parseSessionsResponse,
  parseMessagesResponse,
  parseRunRequest,
  parseStartedRun,
  parseUploadAttachment,
  parseDeletedSession,
  parseAbortedRun,
  parseRunStatus,
  parseSessionDetails,
} from "./responses"

import type {
  ChatMessage,
  ChatSession,
  LiveAssistant,
  ModelConfig,
  RunOptions,
  SessionSettings,
  QueuedMessage,
  Toast,
  UploadAttachment,
  UseChat,
} from "./types"

const LAST_SESSION_KEY = "lastSession"
const LAST_SESSION_MODE_KEY = "lastSessionMode"
const TOKEN_KEY = "token"
const PAGE_SIZE = 30
const MESSAGE_TAIL = 400
const HISTORY_PAGE_SIZE = 400
const RUN_POLL_INTERVAL_MS = 6_000
const SESSION_REFRESH_INTERVAL_MS = 5_000
const SOCKET_SILENCE_MS = 50_000
const SOCKET_PROBE_MS = 5_000
const QUEUE_REFRESH_INTERVAL_MS = 1_500
const FOLLOWUP_REQUEST_TIMEOUT_MS = 60_000
const RUN_REQUEST_RECOVERY_INTERVAL_MS = 750
const RUN_REQUEST_RECOVERY_MAX_ATTEMPTS = 48
const MAX_STALE_STREAM_KEYS = 128
const MAX_QUEUE_RETRY_RECEIPTS = 64
const HISTORY_PRELOAD_DELAY_MS = 400
const MAX_PRELOAD_ATTEMPTS = 24
const HISTORY_PRELOAD_COOLDOWN_MS = 60_000
type HistorySnapshot = ReturnType<typeof parseMessagesResponse>
type HistoryPreload = { sessionId: string; controller: AbortController; promise: Promise<HistorySnapshot | undefined> }

const storeSessionSelection = (sessionId?: string) => {
  try {
    if (sessionId) {
      localStorage.setItem(LAST_SESSION_KEY, sessionId)
      localStorage.setItem(LAST_SESSION_MODE_KEY, "session")
    } else {
      localStorage.removeItem(LAST_SESSION_KEY)
      localStorage.setItem(LAST_SESSION_MODE_KEY, "new")
    }
  } catch {
    // Session navigation still works when persistent storage is unavailable.
  }
}

const getRouteSessionId = () => location.pathname.match(/^\/c\/([A-Za-z0-9_-]{1,64})\/?$/)?.[1]

type PendingRequest = {
  sessionId?: string
  generation: number
  incognito: boolean
  resolve: (accepted: boolean | undefined) => void
}

type ActiveLiveAssistant = LiveAssistant & {
  canonicalStartSeq: number
}

type QueueResponse = { items: QueuedMessage[]; isPaused: boolean }
type QueueMutation = { id: string; sessionId?: string; generation: number; update: (state: QueueResponse) => QueueResponse }
type QueueRequest = { controller: AbortController; preserveOnNavigation: boolean }
type FollowupReceipt = { id: string; order: number; retryable: boolean }

type SocketMessage = {
  op: string
  requestId?: string
  sessionId?: string
  runId?: string
  message?: ChatMessage
  running?: string[]
  error?: string
  streamId?: string
  revision?: number
  text?: string
  done?: boolean
  messageTs?: number
  responseId?: string
}

class ApiError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(formatRequestError({ message, status }))
    this.status = status
  }
}

const getErrorMessage = (error: unknown) => {
  return formatRequestError({ message: error instanceof Error ? error.message : undefined })
}

const createRequestId = () => {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`
}

const getStreamKey = (sessionId: string, streamId: string) => `${sessionId}:${streamId}`

const getRunKey = (sessionId: string, runId: string) => `${sessionId}:${runId}`

const compareSessions = (left: ChatSession, right: ChatSession) => {
  return Number(right.isPinned) - Number(left.isPinned) || right.mtime - left.mtime || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
}

const getAssistantText = (message: ChatMessage) => {
  return message.blocks
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n")
}

const isCanonicalMatch = (active: ActiveLiveAssistant, message: ChatMessage) => {
  if (message.role !== "assistant") return false
  if (active.responseId && message.responseId === active.responseId) return true
  if (active.messageTs !== undefined && message.ts === active.messageTs) return true
  if (
    active.responseId ||
    active.messageTs !== undefined ||
    message.seq < active.canonicalStartSeq
  ) {
    return false
  }
  return active.text.length > 0 && getAssistantText(message) === active.text
}

const parseApiError = async (response: Response) => {
  const body = await response.text()
  try {
    const parsed: unknown = JSON.parse(body)
    if (typeof parsed === "object" && parsed !== null) {
      const detail = Reflect.get(parsed, "detail")
      if (typeof detail === "string") return detail
      const error = Reflect.get(parsed, "error")
      if (typeof error === "string") return error
    }
  } catch {
    // The plain response body below is more useful than a JSON parse failure.
  }
  return body || `Request failed (${response.status}).`
}

const parseQueueResponse = (value: unknown): QueueResponse => {
  if (!isRecord(value) || !Array.isArray(value.items) || typeof value.isPaused !== "boolean") {
    throw new Error("Invalid queue response.")
  }
  const items = value.items.map((item): QueuedMessage => {
    if (!isRecord(item) || typeof item.id !== "string" || typeof item.prompt !== "string" ||
        !Array.isArray(item.attachments) || !["queued", "sending", "error"].includes(String(item.status))) {
      throw new Error("Invalid queued message.")
    }
    const attachments = item.attachments.map(parseUploadAttachment)
    return {
      id: item.id, prompt: item.prompt, attachments,
      status: item.status === "sending" ? "sending" : item.status === "error" ? "error" : "queued",
      isEditing: item.isEditing === true,
      error: typeof item.error === "string" ? formatRequestError({ message: item.error }) : undefined,
    }
  })
  return { items, isPaused: value.isPaused }
}

const parseSocketMessage = (raw: string): SocketMessage | undefined => {
  try {
    const value: unknown = JSON.parse(raw)
    if (!isRecord(value) || typeof value.op !== "string") return undefined
    return {
      op: value.op,
      requestId: typeof value.requestId === "string" ? value.requestId : undefined,
      sessionId: typeof value.sessionId === "string" ? value.sessionId : undefined,
      runId: typeof value.runId === "string" ? value.runId : undefined,
      message: isRecord(value.message) ? parseChatMessage(value.message) : undefined,
      running: Array.isArray(value.running)
        ? value.running.filter((item): item is string => typeof item === "string")
        : undefined,
      streamId: typeof value.streamId === "string" ? value.streamId : undefined,
      revision:
        typeof value.revision === "number" && Number.isInteger(value.revision)
          ? value.revision
          : undefined,
      text: typeof value.text === "string" ? value.text : undefined,
      done: typeof value.done === "boolean" ? value.done : undefined,
      messageTs:
        typeof value.messageTs === "number" && Number.isFinite(value.messageTs)
          ? value.messageTs
          : undefined,
      responseId: typeof value.responseId === "string" ? value.responseId : undefined,
      error:
        typeof value.message === "string"
          ? formatRequestError({ message: value.message })
          : typeof value.error === "string"
            ? formatRequestError({ message: value.error })
            : undefined,
    }
  } catch {
    return undefined
  }
}

export const useChat = (): UseChat => {
  const [isReady, setIsReady] = useState(false)
  const [isConnected, setIsConnected] = useState(false)
  const [isOpening, setIsOpening] = useState(false)
  const [isSending, setIsSending] = useState(false)
  const [stoppingSessionId, setStoppingSessionId] = useState<string>()
  const [isUpdatingQueue, setIsUpdatingQueue] = useState(false)
  const [queueState, setQueueState] = useState<QueueResponse & { sessionId?: string }>()
  const [isLoadingSessions, setIsLoadingSessions] = useState(false)
  const [isLoadingMore, setIsLoadingMore] = useState(false)
  const [authError, setAuthError] = useState<string>()
  const [sessionId, setSessionId] = useState<string | undefined>(getRouteSessionId)
  const [pendingPrompt, setPendingPrompt] = useState<string>()
  const [pendingAttachments, setPendingAttachments] = useState<UploadAttachment[]>([])
  const [recoveredDraft, setRecoveredDraft] = useState<string>()
  const [recoveredAttachments, setRecoveredAttachments] = useState<UploadAttachment[]>([])
  const [searchQuery, setSearchQueryState] = useState("")
  const [sessions, setSessions] = useState<ChatSession[]>([])
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [historyPreview, setHistoryPreview] = useState<CachedHistory>()
  const [olderMessageState, setOlderMessageState] = useState<UseChat["olderMessageState"]>()
  const [liveAssistant, setLiveAssistant] = useState<LiveAssistant>()
  const [cursor, setCursor] = useState<string>()
  const [total, setTotal] = useState(0)
  const [matched, setMatched] = useState(0)
  const [runningSessionIds, setRunningSessionIds] = useState<string[]>([])
  const [toasts, setToasts] = useState<Toast[]>([])

  const tokenRef = useRef("")
  const socketRef = useRef<WebSocket | undefined>(undefined)
  const socketProbeRef = useRef<(() => void) | undefined>(undefined)
  const socketProbeTimerRef = useRef<number | undefined>(undefined)
  const lastSocketActivityRef = useRef(0)
  const reconnectTimerRef = useRef<number | undefined>(undefined)
  const reconnectAttemptsRef = useRef(0)
  const hasRefreshedSocketAuthRef = useRef(false)
  const tokenSaveRevisionRef = useRef(0)
  const sessionIdRef = useRef<string | undefined>(undefined)
  const searchQueryRef = useRef("")
  const cursorRef = useRef<string | undefined>(undefined)
  const nextSeqRef = useRef(0)
  const offsetRef = useRef(0)
  const pendingPromptRef = useRef<string | undefined>(undefined)
  const pendingAttachmentsRef = useRef<UploadAttachment[]>([])
  const pendingStartSeqRef = useRef(0)
  const activeSendRef = useRef<string | undefined>(undefined)
  const openGenerationRef = useRef(0)
  const listGenerationRef = useRef(0)
  const sessionsRef = useRef<ChatSession[]>([])
  const pendingRequestsRef = useRef(new Map<string, PendingRequest>())
  const recoveringRequestIdsRef = useRef(new Set<string>())
  const messagesRef = useRef<ChatMessage[]>([])
  const historiesRef = useRef(new Map<string, CachedHistory>())
  const historyPreloadRef = useRef<HistoryPreload | undefined>(undefined)
  const attemptedPreloadsRef = useRef(new Map<string, number>())
  const historyAccessRevisionRef = useRef(0)
  const openingHistoryRequestRef = useRef<AbortController | undefined>(undefined)
  const cacheableSessionRef = useRef<string | undefined>(undefined)
  const hasOlderRef = useRef(false)
  const olderMessageRequestRef = useRef<AbortController | undefined>(undefined)
  const liveAssistantRef = useRef<ActiveLiveAssistant | undefined>(undefined)
  const activeRunIdsRef = useRef(new Map<string, string>())
  const retiredStreamIdsRef = useRef(new Set<string>())
  const abortedRunIdsRef = useRef(new Set<string>())
  const isUnmountedRef = useRef(false)
  const queueMutationRef = useRef<string | undefined>(undefined)
  const queueRevisionRef = useRef(0)
  const queueRequestRef = useRef<QueueRequest | undefined>(undefined)
  const queueBaseRef = useRef<(QueueResponse & { sessionId?: string }) | undefined>(undefined)
  const queueMutationsRef = useRef<QueueMutation[]>([])
  const queueDeliveryRef = useRef<Promise<unknown>>(Promise.resolve())
  const activeDeliveryRef = useRef<Promise<boolean | undefined> | undefined>(undefined)
  const sessionMutationsRef = useRef<{ key: string; id: string; settings: SessionSettings }[]>([])
  const sessionBasesRef = useRef(new Map<string, SessionSettings>())
  const sessionWritesRef = useRef(new Map<string, Promise<unknown>>())
  const deletingSessionsRef = useRef(new Set<string>())
  const followupReceiptsRef = useRef(new Map<string, FollowupReceipt>())
  const followupReceiptOrderRef = useRef(0)
  const heldQueueEditRef = useRef<{ sessionId: string; id: string } | undefined>(undefined)

  const rememberRetiredStream = useCallback((selectedSessionId: string, streamId: string) => {
    const retired = retiredStreamIdsRef.current
    retired.add(getStreamKey(selectedSessionId, streamId))
    if (retired.size > MAX_STALE_STREAM_KEYS) {
      const oldest = retired.values().next().value
      if (typeof oldest === "string") retired.delete(oldest)
    }
  }, [])

  const clearLiveAssistant = useCallback(() => {
    liveAssistantRef.current = undefined
    setLiveAssistant(undefined)
  }, [])

  const retireLiveAssistant = useCallback(
    (expectedSessionId?: string, expectedStreamId?: string) => {
      const active = liveAssistantRef.current
      if (
        !active ||
        (expectedSessionId !== undefined && active.sessionId !== expectedSessionId) ||
        (expectedStreamId !== undefined && active.streamId !== expectedStreamId)
      ) {
        return
      }
      rememberRetiredStream(active.sessionId, active.streamId)
      clearLiveAssistant()
    },
    [clearLiveAssistant, rememberRetiredStream],
  )

  const reconcileLiveAssistant = useCallback(
    (canonicalMessages: ChatMessage[]) => {
      const active = liveAssistantRef.current
      if (!active || active.sessionId !== sessionIdRef.current) return
      const reconciled = canonicalMessages.some((message) => isCanonicalMatch(active, message))
      if (reconciled) retireLiveAssistant(active.sessionId, active.streamId)
    },
    [retireLiveAssistant],
  )

  const pushToast = useCallback(
    (message: string, tone: Toast["tone"] = "error") => {
      const toast = { id: createRequestId(), createdAt: Date.now(), message, tone }
      setToasts((current) => [...current, toast])
    },
    [],
  )

  const storeToken = useCallback((token: string) => {
    try {
      localStorage.setItem(TOKEN_KEY, token)
    } catch {
      pushToast("Connected for this tab, but the access token couldn't be saved.")
    }
  }, [pushToast])

  const dismissToast = useCallback((toastId: string) => {
    setToasts((current) => current.filter((toast) => toast.id !== toastId))
  }, [])

  const updateSessions = useCallback(
    (update: (current: ChatSession[]) => ChatSession[]) => {
      const next = update(sessionsRef.current)
      sessionsRef.current = next
      setSessions(next)
    },
    [],
  )

  const request = useCallback(async (path: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    if (tokenRef.current) headers.set("Authorization", `Bearer ${tokenRef.current}`)
    if (init?.body && typeof init.body === "string") {
      headers.set("Content-Type", "application/json")
    }
    const response = await fetch(path, { ...init, headers })
    if (response.status === 304 && headers.has("If-None-Match")) return response
    if (!response.ok) throw new ApiError(response.status, await parseApiError(response))
    return response
  }, [])

  const api = useCallback(async <T,>(path: string, parse: (value: unknown) => T, init?: RequestInit) => {
    const response = await request(path, init)
    const value: unknown = await response.json()
    return parse(value)
  }, [request])

  const releaseQueueEdit = useCallback(() => {
    const held = heldQueueEditRef.current
    if (!held) return
    heldQueueEditRef.current = undefined
    void request(`/api/sessions/${encodeURIComponent(held.sessionId)}/followups/${encodeURIComponent(held.id)}`, {
      method: "PATCH", body: JSON.stringify({ isEditing: false }), keepalive: true,
      signal: AbortSignal.timeout(FOLLOWUP_REQUEST_TIMEOUT_MS),
    }).catch(() => undefined)
  }, [request])

  const publishQueue = useCallback(() => {
    const selectedSessionId = sessionIdRef.current
    const base: QueueResponse = queueBaseRef.current && queueBaseRef.current.sessionId === selectedSessionId
      ? queueBaseRef.current : { items: [], isPaused: false }
    const next = queueMutationsRef.current
      .filter(mutation => mutation.sessionId === selectedSessionId && mutation.generation === openGenerationRef.current)
      .reduce((state, mutation) => mutation.update(state), base)
    setQueueState({ ...next, sessionId: selectedSessionId })
  }, [])

  const bindStartingQueue = useCallback(({ sessionId, previousGeneration, generation }: { sessionId: string; previousGeneration: number; generation: number }) => {
    queueMutationsRef.current.forEach(mutation => {
      if (mutation.sessionId === undefined && mutation.generation === previousGeneration) {
        mutation.sessionId = sessionId
        mutation.generation = generation
      }
    })
    publishQueue()
  }, [publishQueue])

  const refreshQueue = useCallback(async (signal?: AbortSignal) => {
    const selectedSessionId = sessionIdRef.current
    if (!selectedSessionId || queueMutationRef.current) return
    const generation = openGenerationRef.current
    const revision = ++queueRevisionRef.current
    try {
      const response = await request(`/api/sessions/${encodeURIComponent(selectedSessionId)}/followups`, { cache: "no-store", signal })
      const result = parseQueueResponse(await response.json())
      if (!signal?.aborted && !isUnmountedRef.current && generation === openGenerationRef.current &&
          selectedSessionId === sessionIdRef.current && revision === queueRevisionRef.current && !queueMutationRef.current) {
        queueBaseRef.current = { ...result, sessionId: selectedSessionId }
        publishQueue()
      }
    } catch {
      // Keep the last queue until the next refresh or connection recovery.
    }
  }, [publishQueue, request])

  const sendSocket = useCallback((payload: object) => {
    const socket = socketRef.current
    if (socket?.readyState !== WebSocket.OPEN) return false
    socket.send(JSON.stringify(payload))
    return true
  }, [])

  const subscribe = useCallback(
    (selectedSessionId: string, checkpoint?: Pick<HistorySnapshot, "nextSeq" | "offset">) => {
      sendSocket({
        op: "sub",
        sessionId: selectedSessionId,
        fromSeq: checkpoint?.nextSeq ?? nextSeqRef.current,
        fromOffset: checkpoint?.offset ?? offsetRef.current,
      })
    },
    [sendSocket],
  )

  const abortHistoryPreload = useCallback(() => {
    historyPreloadRef.current?.controller.abort()
    historyPreloadRef.current = undefined
  }, [])

  const detachActiveSend = useCallback(() => {
    const active = activeSendRef.current
    const pending = active ? pendingRequestsRef.current.get(active) : undefined
    if (active && pending?.incognito) {
      pending.resolve(undefined)
      pendingRequestsRef.current.delete(active)
    }
    activeSendRef.current = undefined
    activeDeliveryRef.current = undefined
    setIsSending(false)
  }, [])

  const discardPendingReceipts = useCallback(() => {
    // Undefined tells the composer not to restore drafts after an access change.
    pendingRequestsRef.current.forEach(pending => pending.resolve(undefined))
    pendingRequestsRef.current.clear()
  }, [])

  const clearHistoryCache = useCallback(() => {
    historyAccessRevisionRef.current += 1
    openingHistoryRequestRef.current?.abort()
    olderMessageRequestRef.current?.abort()
    abortHistoryPreload()
    discardPendingReceipts()
    detachActiveSend()
    followupReceiptsRef.current.clear()
    queueRequestRef.current?.controller.abort()
    historiesRef.current.clear()
    attemptedPreloadsRef.current.clear()
    cacheableSessionRef.current = undefined
    messagesRef.current = []
    hasOlderRef.current = false
    nextSeqRef.current = 0
    offsetRef.current = 0
    setMessages([])
    setPendingPrompt(undefined)
    pendingPromptRef.current = undefined
    setPendingAttachments([])
    pendingAttachmentsRef.current = []
    setHistoryPreview(undefined)
    setOlderMessageState(undefined)
    retireLiveAssistant()
  }, [abortHistoryPreload, detachActiveSend, discardPendingReceipts, retireLiveAssistant])

  const rememberCurrentHistory = useCallback(() => {
    const id = sessionIdRef.current
    if (id && id === cacheableSessionRef.current && !deletingSessionsRef.current.has(id)) {
      rememberHistory(historiesRef.current, id, messagesRef.current, hasOlderRef.current)
    }
    cacheableSessionRef.current = undefined
  }, [])

  const requestHistory = useCallback((id: string, tail: number, signal?: AbortSignal) =>
    api(`/api/sessions/${encodeURIComponent(id)}/messages?tail=${tail}`, parseMessagesResponse, {
      cache: "no-store", signal,
    }), [api])

  const resetMessageHistory = useCallback(() => {
    setHistoryPreview(undefined)
    hasOlderRef.current = false
    olderMessageRequestRef.current?.abort()
    olderMessageRequestRef.current = undefined
    setOlderMessageState(undefined)
  }, [])

  const fetchMessages = useCallback(
    async (selectedSessionId: string, generation: number, discardHistory = false, opening?: {
      preview?: CachedHistory; preload?: HistoryPreload; snapshot?: HistorySnapshot; signal: AbortSignal;
    }) => {
      const accessRevision = historyAccessRevisionRef.current
      const warmed = opening?.snapshot ?? await opening?.preload?.promise
      if (opening?.signal.aborted || accessRevision !== historyAccessRevisionRef.current) return false
      const result = warmed?.sessionId === selectedSessionId && (warmed.running || warmed.messages.length)
        ? warmed
        : await requestHistory(selectedSessionId, opening?.preview ? PRELOAD_TAIL : MESSAGE_TAIL, opening?.signal)
      if (
        opening?.signal.aborted ||
        accessRevision !== historyAccessRevisionRef.current ||
        result.sessionId !== selectedSessionId ||
        isUnmountedRef.current ||
        generation !== openGenerationRef.current ||
        sessionIdRef.current !== selectedSessionId
      ) {
        return false
      }
      if (discardHistory) resetMessageHistory()
      const firstMessage = result.messages[0]
      const preview = opening?.preview
      // Reuse a cached prefix only when it meets the authoritative history.
      // An empty result or a gap must not make stale messages look current.
      const preservePreview = result.cacheable && preview && firstMessage &&
        (preview.messages.at(-1)?.seq ?? -1) + 1 >= firstMessage.seq
      const previousMessages = preservePreview ? preview.messages : messagesRef.current
      const olderMessages = firstMessage && !discardHistory
        ? previousMessages.filter((message) => message.seq < firstMessage.seq)
        : []
      const newerMessages = messagesRef.current.filter((message) => message.seq >= result.nextSeq)
      const nextMessages = [...olderMessages, ...result.messages, ...newerMessages]
      hasOlderRef.current = olderMessages.length
        ? preservePreview ? preview.hasOlder : hasOlderRef.current
        : result.hasOlder
      setOlderMessageState((current) => current === "loading" ? current : hasOlderRef.current ? "ready" : undefined)
      cacheableSessionRef.current = result.cacheable ? selectedSessionId : undefined
      if (!result.cacheable || !nextMessages.length) historiesRef.current.delete(selectedSessionId)
      setHistoryPreview(undefined)
      messagesRef.current = nextMessages
      setMessages(nextMessages)
      reconcileLiveAssistant(nextMessages)
      nextSeqRef.current = Math.max(result.nextSeq, (nextMessages.at(-1)?.seq ?? -1) + 1)
      offsetRef.current = result.offset
      if (
        pendingPromptRef.current !== undefined &&
        result.messages.some(
          (message) => message.role === "user" && message.seq >= pendingStartSeqRef.current,
        )
      ) {
        setPendingPrompt(undefined)
        pendingPromptRef.current = undefined
        setPendingAttachments([])
        pendingAttachmentsRef.current = []
      }
      setRunningSessionIds((current) => {
        const withoutSelected = current.filter((id) => id !== selectedSessionId)
        return result.running ? [...withoutSelected, selectedSessionId] : withoutSelected
      })
      subscribe(selectedSessionId, result)
      return nextMessages.length > 0 || result.running
    },
    [reconcileLiveAssistant, requestHistory, resetMessageHistory, subscribe],
  )

  const loadOlderMessages = useCallback(async (beforePrepend?: (signal: AbortSignal) => void | Promise<void>) => {
    const id = sessionIdRef.current
    const before = messagesRef.current[0]?.seq
    if (!id || before === undefined || !olderMessageState || olderMessageRequestRef.current) return
    const controller = new AbortController()
    const generation = openGenerationRef.current
    olderMessageRequestRef.current = controller
    setOlderMessageState("loading")
    try {
      const page = await api(
        `/api/sessions/${encodeURIComponent(id)}/messages?tail=${HISTORY_PAGE_SIZE}&before=${before}`,
        parseMessagesResponse, { cache: "no-store", signal: controller.signal },
      )
      if (controller.signal.aborted || generation !== openGenerationRef.current) return
      if (page.messages.length && beforePrepend) {
        await beforePrepend(controller.signal)
        if (controller.signal.aborted || generation !== openGenerationRef.current) return
      }
      const earliest = messagesRef.current[0]?.seq ?? before
      const prefix = page.messages.filter((message) => message.seq < earliest)
      if (prefix.length) {
        const nextMessages = [...prefix, ...messagesRef.current]
        messagesRef.current = nextMessages
        setMessages(nextMessages)
      }
      hasOlderRef.current = page.hasOlder && prefix.length > 0
      setOlderMessageState(hasOlderRef.current ? "ready" : undefined)
    } catch {
      if (!controller.signal.aborted) setOlderMessageState("error")
    } finally {
      if (olderMessageRequestRef.current === controller) olderMessageRequestRef.current = undefined
    }
  }, [api, olderMessageState])

  const loadSessionPage = useCallback(
    async (mode: "reset" | "refresh" | "more", signal?: AbortSignal) => {
      if (mode === "more" && !cursorRef.current) return
      const generation = ++listGenerationRef.current
      const cursorBefore = cursorRef.current
      const hadSessions = sessionsRef.current.length > 0
      mode === "more" ? setIsLoadingMore(true) : setIsLoadingSessions(true)
      const params = new URLSearchParams({ limit: String(PAGE_SIZE) })
      if (mode === "more" && cursorRef.current) params.set("cursor", cursorRef.current)
      if (searchQueryRef.current.trim()) params.set("q", searchQueryRef.current.trim())
      try {
        const result = await api(`/api/sessions?${params}`, parseSessionsResponse, { cache: "no-store", signal })
        if (signal?.aborted || generation !== listGenerationRef.current || isUnmountedRef.current) return
        for (const item of result.items) {
          if (!item.incognito) continue
          historiesRef.current.delete(item.id)
          if (historyPreloadRef.current?.sessionId === item.id) abortHistoryPreload()
          if (item.id === sessionIdRef.current) {
            cacheableSessionRef.current = undefined
            setHistoryPreview(undefined)
          }
        }
        updateSessions((current) => {
          const firstPageTail = result.items.at(-1)
          const previous =
            mode === "more"
              ? current
              : mode === "refresh" && result.nextCursor && firstPageTail != null
                ? current.filter((item) => compareSessions(item, firstPageTail) > 0)
                : []
          const byId = new Map(previous.map((item) => [item.id, item]))
          const existingById = new Map(current.map((item) => [item.id, item]))
          result.items.filter(item => !deletingSessionsRef.current.has(item.id)).forEach((item) => {
            const existing = existingById.get(item.id)
            const settings = sessionMutationsRef.current.filter(mutation => mutation.id === item.id)
              .reduce<SessionSettings>((current, mutation) => ({ ...current, ...mutation.settings }), {})
            byId.set(item.id, { ...(existing && existing.mtime > item.mtime
              ? { ...item, mtime: existing.mtime, updatedAt: existing.updatedAt } : item), ...settings })
          })
          return [...byId.values()].filter(item => !deletingSessionsRef.current.has(item.id)).sort(compareSessions)
        })
        const nextCursor =
          mode === "refresh" && hadSessions && result.nextCursor ? cursorBefore : result.nextCursor
        cursorRef.current = nextCursor
        setCursor(nextCursor)
        setTotal(result.total)
        setMatched(result.matched)
      } catch (error) {
        if (!signal?.aborted && generation === listGenerationRef.current && !isUnmountedRef.current) {
          if (error instanceof ApiError && error.status === 401) {
            clearHistoryCache()
            setAuthError("Authentication failed. Sign in again and reload the page.")
          } else if (mode !== "refresh") {
            pushToast(`Couldn't load conversations. ${getErrorMessage(error)}`)
          }
        }
      } finally {
        if (generation === listGenerationRef.current && !isUnmountedRef.current) {
          setIsLoadingSessions(false)
          setIsLoadingMore(false)
        }
      }
    },
    [abortHistoryPreload, api, clearHistoryCache, pushToast, updateSessions],
  )

  const refreshSessions = useCallback(async (signal?: AbortSignal) => {
    await loadSessionPage("refresh", signal)
  }, [loadSessionPage])

  const loadMore = useCallback(async () => {
    await loadSessionPage("more")
  }, [loadSessionPage])

  const openSession = useCallback(
    async (selectedSessionId: string, shouldNavigate = true, options?: { keepCurrentOnFailure: boolean; signal?: AbortSignal }) => {
      let snapshot: HistorySnapshot | undefined
      if (options?.keepCurrentOnFailure) {
        // The current conversation stays selected and subscribed while we check its child.
        const generation = openGenerationRef.current
        const accessRevision = historyAccessRevisionRef.current
        try {
          const result = await requestHistory(selectedSessionId, MESSAGE_TAIL, options.signal)
          if (result.sessionId === selectedSessionId && (result.running || result.messages.length)) {
            snapshot = result
          }
        } catch {
          // Keep the current conversation open on failed history requests.
        }
        if (options.signal?.aborted || generation !== openGenerationRef.current ||
            accessRevision !== historyAccessRevisionRef.current || isUnmountedRef.current) return false
        if (!snapshot) {
          pushToast("Couldn't open this agent’s conversation. Try again.")
          return false
        }
      }
      openingHistoryRequestRef.current?.abort()
      const preload = historyPreloadRef.current?.sessionId === selectedSessionId ? historyPreloadRef.current : undefined
      if (preload) historyPreloadRef.current = undefined
      else abortHistoryPreload()
      const controller = preload?.controller ?? new AbortController()
      openingHistoryRequestRef.current = controller
      rememberCurrentHistory()
      const privateSession = sessionsRef.current.some(item => item.id === selectedSessionId && item.incognito)
      const preview = privateSession ? undefined : cachedHistory(historiesRef.current, selectedSessionId)
      releaseQueueEdit()
      if (!queueRequestRef.current?.preserveOnNavigation) queueRequestRef.current?.controller.abort()
      detachActiveSend()
      const previousSessionId = sessionIdRef.current
      if (previousSessionId && previousSessionId !== selectedSessionId) {
        sendSocket({ op: "unsub", sessionId: previousSessionId })
      }
      const generation = ++openGenerationRef.current
      clearLiveAssistant()
      sessionIdRef.current = selectedSessionId
      setSessionId(selectedSessionId)
      messagesRef.current = []
      setMessages([])
      resetMessageHistory()
      setHistoryPreview(preview)
      setPendingPrompt(undefined)
      pendingPromptRef.current = undefined
      setPendingAttachments([])
      pendingAttachmentsRef.current = []
      setIsOpening(true)
      nextSeqRef.current = 0
      offsetRef.current = 0
      storeSessionSelection(selectedSessionId)
      if (
        shouldNavigate &&
        location.pathname !== `/c/${encodeURIComponent(selectedSessionId)}`
      ) {
        navigateRelay(`/c/${encodeURIComponent(selectedSessionId)}`)
      }
      function forgetMissingConversation() {
        historiesRef.current.delete(selectedSessionId)
        sessionIdRef.current = undefined
        setSessionId(undefined)
        setHistoryPreview(undefined)
        storeSessionSelection()
        if (location.pathname.startsWith("/c/")) history.replaceState({}, "", "/")
        pushToast("That conversation is no longer available.")
      }
      try {
        const exists = await fetchMessages(selectedSessionId, generation, false, {
          preview, preload, snapshot, signal: controller.signal,
        })
        if (!exists && !controller.signal.aborted && generation === openGenerationRef.current) forgetMissingConversation()
        return exists
      } catch (error) {
        if (
          generation === openGenerationRef.current &&
          sessionIdRef.current === selectedSessionId
        ) {
          if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
            clearHistoryCache()
            setAuthError("Authentication failed. Sign in again to reconnect.")
          } else if (error instanceof ApiError && error.status === 404) {
            forgetMissingConversation()
          } else if (!controller.signal.aborted) {
            pushToast(preview ? "Couldn't refresh this conversation. Showing cached messages."
              : `Couldn't open the conversation. ${getErrorMessage(error)}`)
          }
        }
        return Boolean(preview && !(error instanceof ApiError && [401, 403, 404].includes(error.status)))
      } finally {
        if (openingHistoryRequestRef.current === controller) openingHistoryRequestRef.current = undefined
        if (generation === openGenerationRef.current && !isUnmountedRef.current) {
          setIsOpening(false)
        }
      }
    },
    [abortHistoryPreload, clearHistoryCache, clearLiveAssistant, detachActiveSend, fetchMessages, pushToast,
      releaseQueueEdit, rememberCurrentHistory, requestHistory, resetMessageHistory, sendSocket],
  )

  const refreshMessages = useCallback(async () => {
    const id = sessionIdRef.current
    if (!id) return false
    return await fetchMessages(id, openGenerationRef.current, true)
  }, [fetchMessages])

  useEffect(() => {
    if (!sessionId || isOpening || historyPreview || !isReady || authError) return
    const id = sessionId
    const controller = new AbortController()
    let isMarking = false
    async function markRead() {
      if (document.visibilityState !== "visible" || isMarking) return
      isMarking = true
      try {
        await request(`/api/native/sessions/${encodeURIComponent(id)}/read`, { method: "POST", signal: controller.signal })
        if (!controller.signal.aborted) updateSessions(current => current.map(item => item.id === id ? { ...item, unread: false } : item))
      } catch {
        // The next visible message or session refresh retries native read state.
      } finally { isMarking = false }
    }
    void markRead()
    document.addEventListener("visibilitychange", markRead)
    return () => { controller.abort(); document.removeEventListener("visibilitychange", markRead) }
  }, [sessionId, isOpening, historyPreview, isReady, authError, messages.at(-1)?.seq, request, updateSessions])

  const restoreSavedSession = useCallback(async (sessionPage?: Promise<void>) => {
    const routeSessionId = getRouteSessionId()
    let mode: string | null = null
    let savedSessionId: string | null = null
    try {
      mode = localStorage.getItem(LAST_SESSION_MODE_KEY)
      savedSessionId = localStorage.getItem(LAST_SESSION_KEY)
    } catch {
      // Restore the available session list when persistent storage is unavailable.
    }
    const lastSessionId = routeSessionId ?? (mode === "new" ? undefined : savedSessionId)
    if (lastSessionId) {
      const restored = await openSession(lastSessionId, Boolean(routeSessionId))
      if (!restored && !routeSessionId) {
        await sessionPage
        if (sessionsRef.current[0]) await openSession(sessionsRef.current[0].id, false)
      }
      return
    }
    if (mode === "new") return
    await sessionPage
    if (sessionsRef.current[0]) {
      await openSession(sessionsRef.current[0].id, false)
    }
  }, [openSession])

  const newChat = useCallback(() => {
    openingHistoryRequestRef.current?.abort()
    openingHistoryRequestRef.current = undefined
    abortHistoryPreload()
    rememberCurrentHistory()
    if (!queueRequestRef.current?.preserveOnNavigation) queueRequestRef.current?.controller.abort()
    releaseQueueEdit()
    detachActiveSend()
    const previousSessionId = sessionIdRef.current
    if (previousSessionId) sendSocket({ op: "unsub", sessionId: previousSessionId })
    openGenerationRef.current += 1
    clearLiveAssistant()
    sessionIdRef.current = undefined
    setSessionId(undefined)
    queueBaseRef.current = undefined
    setQueueState(undefined)
    messagesRef.current = []
    setMessages([])
    resetMessageHistory()
    setPendingPrompt(undefined)
    pendingPromptRef.current = undefined
    setPendingAttachments([])
    pendingAttachmentsRef.current = []
    setIsOpening(false)
    nextSeqRef.current = 0
    offsetRef.current = 0
    storeSessionSelection()
    if (location.pathname !== "/") navigateRelay("/")
  }, [abortHistoryPreload, clearLiveAssistant, detachActiveSend, releaseQueueEdit, rememberCurrentHistory, resetMessageHistory, sendSocket])

  const settlePendingRequest = useCallback(
    (requestId: string, accepted: boolean, error?: string) => {
      const pending = pendingRequestsRef.current.get(requestId)
      if (!pending) return undefined
      pendingRequestsRef.current.delete(requestId)
      if (activeSendRef.current === requestId) {
        detachActiveSend()
        if (!accepted) {
          setPendingPrompt(undefined)
          pendingPromptRef.current = undefined
          setPendingAttachments([])
          pendingAttachmentsRef.current = []
        }
      }
      pending.resolve(accepted)
      if (!accepted) pushToast(error ? formatRequestError({ message: error }) : "The message couldn't be sent.")
      return pending
    },
    [detachActiveSend, pushToast],
  )

  const acceptRun = useCallback(
    (requestId: string, acceptedSessionId: string, runId: string) => {
      const pending = pendingRequestsRef.current.get(requestId)
      if (!pending || pending.sessionId && pending.sessionId !== acceptedSessionId) return
      const isCurrent = activeSendRef.current === requestId &&
        pending.generation === openGenerationRef.current && pending.sessionId === sessionIdRef.current
      const accepted = settlePendingRequest(requestId, true)
      if (!accepted) return
      activeRunIdsRef.current.set(acceptedSessionId, runId)
      setRunningSessionIds((current) =>
        current.includes(acceptedSessionId) ? current : [...current, acceptedSessionId],
      )
      if (isCurrent && !accepted.sessionId) {
        const generation = ++openGenerationRef.current
        sessionIdRef.current = acceptedSessionId
        setSessionId(acceptedSessionId)
        bindStartingQueue({ sessionId: acceptedSessionId, previousGeneration: accepted.generation, generation })
        storeSessionSelection(acceptedSessionId)
        nextSeqRef.current = 0
        offsetRef.current = 0
        navigateRelay(`/c/${encodeURIComponent(acceptedSessionId)}`)
        void fetchMessages(acceptedSessionId, generation).catch(() => {
          if (
            generation === openGenerationRef.current &&
            sessionIdRef.current === acceptedSessionId
          ) {
            subscribe(acceptedSessionId)
          }
        })
      }
      void refreshSessions()
    },
    [bindStartingQueue, fetchMessages, refreshSessions, settlePendingRequest, subscribe],
  )

  const recoverPendingRequest = useCallback(
    async (requestId: string) => {
      if (recoveringRequestIdsRef.current.has(requestId)) return
      recoveringRequestIdsRef.current.add(requestId)
      try {
        for (let attempt = 0; attempt < RUN_REQUEST_RECOVERY_MAX_ATTEMPTS; attempt += 1) {
          if (!pendingRequestsRef.current.has(requestId)) return
          try {
            const result = await api(
              `/api/run-requests/${encodeURIComponent(requestId)}`, parseRunRequest,
            )
            if (result.status === "started" && result.sessionId && result.runId) {
              acceptRun(requestId, result.sessionId, result.runId)
              return
            }
            if (result.status === "error") {
              settlePendingRequest(requestId, false, result.message || "The message wasn't accepted.")
              return
            }
          } catch {
            // The request may not have reached the registry before the socket closed.
          }
          await new Promise<void>((resolve) =>
            window.setTimeout(resolve, RUN_REQUEST_RECOVERY_INTERVAL_MS),
          )
        }
        if (pendingRequestsRef.current.has(requestId)) {
          settlePendingRequest(
            requestId,
            false,
            "Delivery status is unknown. Your draft was kept; check the conversation before sending it again.",
          )
        }
      } finally {
        recoveringRequestIdsRef.current.delete(requestId)
      }
    },
    [acceptRun, api, settlePendingRequest],
  )

  const handleSocketMessage = useCallback(
    (event: MessageEvent<string>) => {
      const payload = parseSocketMessage(event.data)
      if (!payload) return
      if (payload.op === "ping") {
        sendSocket({ op: "pong" })
        return
      }
      if (payload.op === "hello") {
        setRunningSessionIds((current) => [...new Set([...current, ...(payload.running ?? [])])])
        return
      }
      if (payload.op === "queue.changed" && payload.sessionId === sessionIdRef.current) {
        void refreshQueue()
        return
      }
      if (payload.op === "run.started" && !payload.requestId && payload.sessionId && payload.runId) {
        const startedSessionId = payload.sessionId
        activeRunIdsRef.current.set(startedSessionId, payload.runId)
        setRunningSessionIds((current) => current.includes(startedSessionId) ? current : [...current, startedSessionId])
        if (payload.sessionId === sessionIdRef.current) {
          void fetchMessages(payload.sessionId, openGenerationRef.current).catch(() => undefined)
          void refreshQueue()
        }
        return
      }
      if (
        payload.op === "run.started" &&
        payload.requestId &&
        payload.sessionId &&
        payload.runId
      ) {
        acceptRun(payload.requestId, payload.sessionId, payload.runId)
        return
      }
      if (payload.op === "error" && payload.requestId) {
        settlePendingRequest(payload.requestId, false, payload.error)
        return
      }
      if (
        payload.op === "msg.delta" &&
        payload.sessionId &&
        payload.runId &&
        payload.streamId &&
        payload.revision !== undefined &&
        payload.text !== undefined &&
        payload.done !== undefined
      ) {
        if (payload.sessionId !== sessionIdRef.current || payload.revision < 0) return
        const streamKey = getStreamKey(payload.sessionId, payload.streamId)
        if (
          retiredStreamIdsRef.current.has(streamKey) ||
          abortedRunIdsRef.current.has(getRunKey(payload.sessionId, payload.runId))
        ) {
          return
        }
        const current = liveAssistantRef.current
        if (
          current?.sessionId === payload.sessionId &&
          current.streamId === payload.streamId &&
          payload.revision <= current.revision
        ) {
          return
        }
        const sameStream =
          current?.sessionId === payload.sessionId && current.streamId === payload.streamId
        const next: ActiveLiveAssistant = {
          sessionId: payload.sessionId,
          runId: payload.runId,
          streamId: payload.streamId,
          revision: payload.revision,
          text: payload.text,
          done: payload.done,
          messageTs: payload.messageTs ?? (sameStream ? current.messageTs : undefined),
          responseId: payload.responseId ?? (sameStream ? current.responseId : undefined),
          canonicalStartSeq: sameStream ? current.canonicalStartSeq : nextSeqRef.current,
        }
        const alreadyCanonical = messagesRef.current.some((message) => {
          if (isCanonicalMatch(next, message)) return true
          return (
            !next.responseId &&
            next.messageTs === undefined &&
            next.done &&
            message.role === "assistant" &&
            message.seq === nextSeqRef.current - 1 &&
            getAssistantText(message) === next.text
          )
        })
        if (alreadyCanonical) {
          if (sameStream) retireLiveAssistant(next.sessionId, next.streamId)
          rememberRetiredStream(next.sessionId, next.streamId)
          return
        }
        if (current && !sameStream) {
          retireLiveAssistant(current.sessionId, current.streamId)
        }
        liveAssistantRef.current = next
        activeRunIdsRef.current.set(next.sessionId, next.runId)
        setLiveAssistant({
          sessionId: next.sessionId,
          runId: next.runId,
          streamId: next.streamId,
          revision: next.revision,
          text: next.text,
          done: next.done,
          messageTs: next.messageTs,
          responseId: next.responseId,
        })
        return
      }
      if (payload.op === "msg" && payload.sessionId && payload.message) {
        const incomingMessage = payload.message
        if ((incomingMessage.role === "user" || incomingMessage.role === "assistant") &&
            typeof incomingMessage.ts === "number" && Number.isFinite(incomingMessage.ts)) {
          const timestamp = incomingMessage.ts / 1000
          const updatedAt = new Date(incomingMessage.ts).toISOString()
          updateSessions((current) => current.map((session) =>
            session.id === payload.sessionId && timestamp > session.mtime
              ? { ...session, mtime: timestamp, updatedAt }
              : session,
          ).sort(compareSessions))
          if (incomingMessage.role === "user") void refreshSessions()
        }
        if (payload.sessionId !== sessionIdRef.current) return
        if (incomingMessage.role === "user") {
          setPendingPrompt(undefined)
          pendingPromptRef.current = undefined
          setPendingAttachments([])
          pendingAttachmentsRef.current = []
        }
        const currentMessages = messagesRef.current
        const index = currentMessages.findIndex((message) => message.seq === incomingMessage.seq)
        const nextMessages =
          index < 0
            ? [...currentMessages, incomingMessage]
            : currentMessages.map((message, itemIndex) =>
                itemIndex === index ? incomingMessage : message,
              )
        messagesRef.current = nextMessages
        setMessages(nextMessages)
        reconcileLiveAssistant([incomingMessage])
        nextSeqRef.current = Math.max(nextSeqRef.current, incomingMessage.seq + 1)
        return
      }
      if (payload.op === "run.done" && payload.sessionId && payload.runId) {
        const activeRunId = activeRunIdsRef.current.get(payload.sessionId)
        if (activeRunId && activeRunId !== payload.runId) {
          void refreshSessions()
          return
        }
        activeRunIdsRef.current.delete(payload.sessionId)
        setRunningSessionIds((current) => current.filter((id) => id !== payload.sessionId))
        if (payload.sessionId === sessionIdRef.current) {
          const generation = openGenerationRef.current
          void fetchMessages(payload.sessionId, generation)
            .then(() => {
              if (
                generation !== openGenerationRef.current ||
                payload.sessionId !== sessionIdRef.current
              ) {
                return
              }
              if (pendingPromptRef.current !== undefined) {
                setRecoveredDraft(pendingPromptRef.current)
                setRecoveredAttachments(pendingAttachmentsRef.current)
                setPendingPrompt(undefined)
                pendingPromptRef.current = undefined
                setPendingAttachments([])
                pendingAttachmentsRef.current = []
                pushToast(`${payload.error ?? "The response couldn't start."} Your message was restored.`)
              } else if (payload.error) {
                pushToast(payload.error)
              }
            })
            .catch(() => {
              if (
                generation !== openGenerationRef.current ||
                payload.sessionId !== sessionIdRef.current ||
                pendingPromptRef.current === undefined
              ) {
                return
              }
              setRecoveredDraft(pendingPromptRef.current)
              setRecoveredAttachments(pendingAttachmentsRef.current)
              setPendingPrompt(undefined)
              pendingPromptRef.current = undefined
              setPendingAttachments([])
              pendingAttachmentsRef.current = []
              pushToast("The response ended, but its messages couldn't be loaded. Your message was restored.")
            })
        }
        void refreshSessions()
        return
      }
      if (payload.op === "session.deleted" && payload.sessionId) {
        historiesRef.current.delete(payload.sessionId)
        if (historyPreloadRef.current?.sessionId === payload.sessionId) abortHistoryPreload()
        if (cacheableSessionRef.current === payload.sessionId) cacheableSessionRef.current = undefined
        updateSessions((current) =>
          current.filter((session) => session.id !== payload.sessionId),
        )
        if (payload.sessionId === sessionIdRef.current) newChat()
      }
    },
    [
      abortHistoryPreload,
      acceptRun,
      fetchMessages,
      newChat,
      pushToast,
      reconcileLiveAssistant,
      rememberRetiredStream,
      refreshSessions,
      refreshQueue,
      retireLiveAssistant,
      sendSocket,
      settlePendingRequest,
      subscribe,
      updateSessions,
    ],
  )

  const connectSocket = useCallback((bootHistoryGeneration?: number) => {
    if (isUnmountedRef.current) return
    const current = socketRef.current
    if (current?.readyState === WebSocket.OPEN || current?.readyState === WebSocket.CONNECTING) return
    window.clearTimeout(reconnectTimerRef.current)
    reconnectTimerRef.current = undefined
    const protocol = location.protocol === "https:" ? "wss:" : "ws:"
    const socket = new WebSocket(`${protocol}//${location.host}/ws`)
    let didOpen = false
    function cancelProbe() {
      window.clearTimeout(socketProbeTimerRef.current)
      socketProbeTimerRef.current = undefined
    }
    cancelProbe()
    socketRef.current = socket
    socketProbeRef.current = () => {
      if (socketRef.current !== socket || socket.readyState !== WebSocket.OPEN ||
          socketProbeTimerRef.current !== undefined) return
      const sentAt = performance.now()
      socketProbeTimerRef.current = window.setTimeout(() => {
        socketProbeTimerRef.current = undefined
        if (socketRef.current !== socket || document.visibilityState !== "visible" ||
            performance.now() - sentAt > 2 * SOCKET_PROBE_MS) return
        // The closing handshake can also stall. Recover pending requests immediately.
        handleDisconnect(4000)
        socket.close(4000, "No heartbeat")
      }, SOCKET_PROBE_MS)
      socket.send(JSON.stringify({ op: "ping" }))
    }
    socket.onopen = () => {
      if (socketRef.current !== socket) return
      didOpen = true
      lastSocketActivityRef.current = performance.now()
      hasRefreshedSocketAuthRef.current = false
      reconnectAttemptsRef.current = 0
      setIsConnected(true)
      const selectedSessionId = sessionIdRef.current
      if (selectedSessionId) {
        if (openingHistoryRequestRef.current) return
        const generation = openGenerationRef.current
        if (generation === bootHistoryGeneration && messagesRef.current.length > 0) {
          // Boot has a fresh sequence and file offset. The subscription replays
          // messages written after that snapshot. Reconnects still reload history.
          subscribe(selectedSessionId)
          return
        }
        void fetchMessages(selectedSessionId, generation).catch(() => {
          if (
            generation === openGenerationRef.current &&
            sessionIdRef.current === selectedSessionId
          ) {
            subscribe(selectedSessionId)
          }
        })
      }
    }
    socket.onmessage = (event) => {
      if (socketRef.current !== socket) return
      lastSocketActivityRef.current = performance.now()
      cancelProbe()
      handleSocketMessage(event)
    }
    socket.onerror = () => undefined
    socket.onclose = (event) => handleDisconnect(event.code)

    function handleDisconnect(code: number) {
      if (socketRef.current !== socket || isUnmountedRef.current) return
      cancelProbe()
      socketRef.current = undefined
      socketProbeRef.current = undefined
      setIsConnected(false)
      const closedWithToken = tokenRef.current
      const tokenSaveRevision = tokenSaveRevisionRef.current
      pendingRequestsRef.current.forEach((_pending, requestId) => {
        void recoverPendingRequest(requestId)
      })
      if (code === 4401 && hasRefreshedSocketAuthRef.current) {
        clearHistoryCache()
        setAuthError("Authentication failed. Sign in again to reconnect.")
        return
      }
      if (
        (!didOpen || code === 4401) &&
        closedWithToken &&
        !hasRefreshedSocketAuthRef.current
      ) {
        void fetch("/api/auth", {
          method: "POST",
          headers: { Authorization: `Bearer ${closedWithToken}` },
          signal: AbortSignal.timeout(FOLLOWUP_REQUEST_TIMEOUT_MS),
        }).then(async (response) => {
          if (
            isUnmountedRef.current ||
            closedWithToken !== tokenRef.current ||
            tokenSaveRevision !== tokenSaveRevisionRef.current
          ) return
          if (response.ok) {
            hasRefreshedSocketAuthRef.current = true
            connectSocket()
            return
          }
          if (response.status === 401 || response.status === 403) {
            clearHistoryCache()
            setAuthError(`Authentication failed. ${await parseApiError(response)}`)
            return
          }
          scheduleReconnect()
        }).catch(scheduleReconnect)
        return
      }
      scheduleReconnect()

      function scheduleReconnect() {
        if (
          isUnmountedRef.current ||
          socketRef.current ||
          closedWithToken !== tokenRef.current ||
          tokenSaveRevision !== tokenSaveRevisionRef.current
        ) return
        const delay = Math.min(20_000, 1_000 * 2 ** reconnectAttemptsRef.current++)
        reconnectTimerRef.current = window.setTimeout(() => {
          reconnectTimerRef.current = undefined
          connectSocket()
        }, delay)
      }
    }
  }, [clearHistoryCache, fetchMessages, handleSocketMessage, recoverPendingRequest, subscribe])

  useEffect(() => {
    function probeOnReturn() {
      if (document.visibilityState !== "visible" || isUnmountedRef.current) return
      if (socketRef.current) {
        socketProbeRef.current?.()
      } else if (reconnectTimerRef.current !== undefined) {
        window.clearTimeout(reconnectTimerRef.current)
        reconnectTimerRef.current = undefined
        connectSocket()
      }
    }

    const watchdog = window.setInterval(() => {
      if (document.visibilityState === "visible" &&
          performance.now() - lastSocketActivityRef.current > SOCKET_SILENCE_MS) {
        socketProbeRef.current?.()
      }
    }, 10_000)
    document.addEventListener("visibilitychange", probeOnReturn)
    window.addEventListener("online", probeOnReturn)
    window.addEventListener("pageshow", probeOnReturn)
    return () => {
      window.clearInterval(watchdog)
      document.removeEventListener("visibilitychange", probeOnReturn)
      window.removeEventListener("online", probeOnReturn)
      window.removeEventListener("pageshow", probeOnReturn)
    }
  }, [connectSocket])

  const send = useCallback(
    async (prompt: string, attachments: UploadAttachment[] = [], model?: ModelConfig, options?: RunOptions) => {
      const text = prompt.trim()
      if (!text && attachments.length === 0) return false
      const selectedSessionId = sessionIdRef.current
      if (activeSendRef.current) return false
      const generation = openGenerationRef.current
      const accessRevision = historyAccessRevisionRef.current
      const incognito = options?.mode === "incognito" || sessionsRef.current.some(session => session.id === selectedSessionId && session.incognito)
      const requestId = createRequestId()
      activeSendRef.current = requestId
      const payloadAttachments = attachments.map(({ id, name }) => ({ id, name }))
      const modelOptions = !selectedSessionId && model ? {
        model: `${model.provider}/${model.modelId}`, effort: model.thinkingLevel, speed: model.fastMode ? "fast" : "default",
      } : {}
      const runOptions = selectedSessionId ? {} : options ?? {}
      const socket = socketRef.current
      setPendingPrompt(prompt)
      pendingPromptRef.current = prompt
      setPendingAttachments(attachments)
      pendingAttachmentsRef.current = attachments
      pendingStartSeqRef.current = nextSeqRef.current
      setIsSending(true)
      const delivery = deliver()
      activeDeliveryRef.current = delivery
      return delivery

      async function deliver() {
        if (socket?.readyState === WebSocket.OPEN) {
          return new Promise<boolean | undefined>((resolve) => {
            pendingRequestsRef.current.set(requestId, {
              sessionId: selectedSessionId,
              generation,
              incognito,
              resolve,
            })
            socket.send(
              JSON.stringify(
                selectedSessionId
                  ? {
                      op: "continue",
                      requestId,
                      sessionId: selectedSessionId,
                      prompt: text,
                      attachments: payloadAttachments,
                    }
                  : { op: "run", requestId, prompt: text, attachments: payloadAttachments, ...modelOptions, ...runOptions },
              ),
            )
          })
        }
        try {
          const path = selectedSessionId
            ? `/api/sessions/${encodeURIComponent(selectedSessionId)}/messages`
            : "/api/runs"
          const result = await api(path, parseStartedRun, {
            method: "POST",
            body: JSON.stringify({ prompt: text, attachments: payloadAttachments, ...modelOptions, ...runOptions }),
          })
          if (!hasCurrentAccess()) return undefined
          if (!isActiveDelivery()) {
            if (!incognito) void refreshSessions()
            return true
          }
          if (!selectedSessionId) {
            sessionIdRef.current = result.sessionId
            setSessionId(result.sessionId)
            bindStartingQueue({ sessionId: result.sessionId, previousGeneration: generation, generation })
            storeSessionSelection(result.sessionId)
            subscribe(result.sessionId)
            navigateRelay(`/c/${encodeURIComponent(result.sessionId)}`)
          }
          activeRunIdsRef.current.set(result.sessionId, result.runId)
          setRunningSessionIds((current) =>
            current.includes(result.sessionId) ? current : [...current, result.sessionId],
          )
          void refreshSessions()
          return true
        } catch (error) {
          if (!hasCurrentAccess() || incognito && !isActiveDelivery()) return undefined
          if (isActiveDelivery()) {
            setPendingPrompt(undefined)
            pendingPromptRef.current = undefined
            setPendingAttachments([])
            pendingAttachmentsRef.current = []
            pushToast(`Couldn't send the message. ${getErrorMessage(error)}`)
          }
          return false
        } finally {
          if (activeSendRef.current === requestId) {
            activeSendRef.current = undefined
            setIsSending(false)
          }
        }
      }
      function hasCurrentAccess() {
        return !isUnmountedRef.current && accessRevision === historyAccessRevisionRef.current
      }
      function isActiveDelivery() {
        return activeSendRef.current === requestId &&
          generation === openGenerationRef.current && sessionIdRef.current === selectedSessionId
      }
    },
    [api, bindStartingQueue, pushToast, refreshSessions, subscribe],
  )

  const mutateQueue = useCallback(({ suffix, method, body, update, onEnqueue }: {
    suffix: string; method: string; body?: object; update: (state: QueueResponse) => QueueResponse;
    onEnqueue?: (sessionId: string) => void;
  }) => {
    const selectedSessionId = sessionIdRef.current
    if (!selectedSessionId && !activeSendRef.current) return Promise.resolve(false)
    const generation = openGenerationRef.current
    const accessRevision = historyAccessRevisionRef.current
    const mutationId = createRequestId()
    const mutation = { id: mutationId, sessionId: selectedSessionId, generation, update }
    queueMutationsRef.current.push(mutation)
    queueMutationRef.current = mutationId
    queueRevisionRef.current += 1
    setIsUpdatingQueue(true)
    publishQueue()
    const startingRun = activeSendRef.current ? activeDeliveryRef.current : undefined
    const delivery = queueDeliveryRef.current.then(async () => {
      let selectedSessionId = mutation.sessionId
      let generation = mutation.generation
      let queuedRequest: QueueRequest | undefined
      try {
        if (startingRun && !await startingRun) throw new Error("The response could not start. Try sending this message again.")
        selectedSessionId = mutation.sessionId
        generation = mutation.generation
        if (!selectedSessionId || isUnmountedRef.current || accessRevision !== historyAccessRevisionRef.current ||
            generation !== openGenerationRef.current || selectedSessionId !== sessionIdRef.current) return false
        onEnqueue?.(selectedSessionId)
        const controller = new AbortController()
        queuedRequest = { controller, preserveOnNavigation: !!onEnqueue }
        queueRequestRef.current = queuedRequest
        const response = await request(`/api/sessions/${encodeURIComponent(selectedSessionId)}/${suffix}`, {
          method, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(FOLLOWUP_REQUEST_TIMEOUT_MS)]),
        })
        const result = parseQueueResponse(await response.json())
        if (accessRevision !== historyAccessRevisionRef.current) return false
        if (!isUnmountedRef.current && generation === openGenerationRef.current && selectedSessionId === sessionIdRef.current) {
          queueBaseRef.current = { ...result, sessionId: selectedSessionId }
          const steeredItemId = suffix.match(/^followups\/([^/]+)\/steer$/)?.[1]
          if (steeredItemId && result.items.some(item => item.id === decodeURIComponent(steeredItemId))) {
            pushToast("The message could not be delivered. It is still in your queue.")
            return false
          }
          if (steeredItemId) {
            const deliveredSessionId = selectedSessionId
            setRunningSessionIds(current => current.includes(deliveredSessionId) ? current : [...current, deliveredSessionId])
            void fetchMessages(selectedSessionId, generation).catch(() => undefined)
          }
        }
        return true
      } catch (error) {
        if (!isUnmountedRef.current && accessRevision === historyAccessRevisionRef.current &&
            generation === openGenerationRef.current && selectedSessionId === sessionIdRef.current) {
          pushToast(`Couldn't update the message. ${getErrorMessage(error)}`)
        }
        return false
      } finally {
        if (queueRequestRef.current === queuedRequest) queueRequestRef.current = undefined
        queueMutationsRef.current = queueMutationsRef.current.filter(mutation => mutation.id !== mutationId)
        queueMutationRef.current = queueMutationsRef.current.at(-1)?.id
        queueRevisionRef.current += 1
        if (!isUnmountedRef.current) {
          setIsUpdatingQueue(queueMutationsRef.current.length > 0)
          publishQueue()
          if (!queueMutationRef.current) void refreshQueue()
        }
      }
    })
    queueDeliveryRef.current = delivery
    return delivery
  }, [fetchMessages, publishQueue, pushToast, refreshQueue, request])

  const queue = useCallback(async (prompt: string, attachments: UploadAttachment[] = [], shouldSteer = false) => {
    const text = prompt.trim()
    if (!text && attachments.length === 0) return false
    const accessRevision = historyAccessRevisionRef.current
    const launchGeneration = openGenerationRef.current
    const payloadAttachments = attachments.map(({ id, name }) => ({ id, name }))
    const keyFor = (sessionId?: string) => JSON.stringify({
      scope: sessionId ?? launchGeneration, prompt: text, attachments: payloadAttachments, shouldSteer,
    })
    const receipts = followupReceiptsRef.current
    let key = keyFor(sessionIdRef.current)
    const previous = receipts.get(key)
    const id = previous?.retryable ? previous.id : createRequestId()
    const receipt = { id, order: ++followupReceiptOrderRef.current, retryable: false }
    receipts.set(key, receipt)
    const accepted = await mutateQueue({
      suffix: "followups", method: "POST", body: { id, prompt: text, attachments: payloadAttachments, delivery: shouldSteer ? "steer" : "queue" },
      update: state => ({ ...state, items: [...state.items.filter(item => item.id !== id), { id, prompt: text, attachments, status: "queued" }] }),
      onEnqueue: sessionId => {
        const actualKey = keyFor(sessionId)
        if (actualKey === key) return
        if (receipts.get(key) === receipt) receipts.delete(key)
        key = actualKey
        if ((receipts.get(key)?.order ?? 0) < receipt.order) receipts.set(key, receipt)
      },
    })
    if (isUnmountedRef.current || accessRevision !== historyAccessRevisionRef.current) return undefined
    if (receipts.get(key) === receipt) {
      if (accepted) receipts.delete(key)
      else {
        receipt.retryable = true
        for (const [oldKey, oldReceipt] of receipts) {
          if (receipts.size <= MAX_QUEUE_RETRY_RECEIPTS) break
          if (oldReceipt.retryable) receipts.delete(oldKey)
        }
      }
    }
    return accepted
  }, [mutateQueue])

  const editQueuedMessage = useCallback(async (id: string, prompt: string, attachments?: UploadAttachment[]) => {
    const accepted = await mutateQueue({
      suffix: `followups/${encodeURIComponent(id)}`, method: "PATCH",
      body: { prompt: prompt.trim(), isEditing: false, ...(attachments ? { attachments: attachments.map(({ id, name }) => ({ id, name })) } : {}) },
      update: state => ({ ...state, items: state.items.map(item => item.id === id ? { ...item, prompt: prompt.trim(), isEditing: false, status: "queued", error: undefined, ...(attachments ? { attachments } : {}) } : item) }),
    })
    if (accepted && heldQueueEditRef.current?.id === id) heldQueueEditRef.current = undefined
    return accepted
  }, [mutateQueue])
  const beginEditQueuedMessage = useCallback(async (id: string) => {
    const selectedSessionId = sessionIdRef.current
    if (!selectedSessionId) return false
    releaseQueueEdit()
    const generation = openGenerationRef.current
    heldQueueEditRef.current = { sessionId: selectedSessionId, id }
    const accepted = await mutateQueue({
      suffix: `followups/${encodeURIComponent(id)}`, method: "PATCH", body: { isEditing: true },
      update: state => ({ ...state, items: state.items.map(item => item.id === id ? { ...item, isEditing: true } : item) }),
    })
    if (!accepted || isUnmountedRef.current || generation !== openGenerationRef.current || selectedSessionId !== sessionIdRef.current) {
      releaseQueueEdit()
      return false
    }
    return true
  }, [mutateQueue, releaseQueueEdit])
  const cancelEditQueuedMessage = useCallback(async (id: string) => {
    const accepted = await mutateQueue({
      suffix: `followups/${encodeURIComponent(id)}`, method: "PATCH", body: { isEditing: false },
      update: state => ({ ...state, items: state.items.map(item => item.id === id ? { ...item, isEditing: false } : item) }),
    })
    if (accepted && heldQueueEditRef.current?.id === id) heldQueueEditRef.current = undefined
    return accepted
  }, [mutateQueue])
  const deleteQueuedMessage = useCallback((id: string) => mutateQueue({
    suffix: `followups/${encodeURIComponent(id)}`, method: "DELETE",
    update: state => ({ ...state, items: state.items.filter(item => item.id !== id) }),
  }), [mutateQueue])
  const steerQueuedMessage = useCallback((id: string) => mutateQueue({
    suffix: `followups/${encodeURIComponent(id)}/steer`, method: "POST",
    update: state => ({ ...state, items: state.items.map(item => item.id === id ? { ...item, status: "sending", error: undefined } : item) }),
  }), [mutateQueue])
  const resumeQueue = useCallback(() => mutateQueue({
    suffix: "followups/resume", method: "POST", update: state => ({ ...state, isPaused: false }),
  }), [mutateQueue])

  const upload = useCallback(
    async (file: File) => {
      try {
        return await api("/api/upload", parseUploadAttachment, {
          method: "POST",
          headers: { "X-Filename": encodeURIComponent(file.name || "attachment") },
          // WebKit's standalone app can lose the body of a disk-backed File during fetch.
          body: file.slice(0, file.size, file.type),
        })
      } catch (error) {
        pushToast(`Couldn't upload the file. ${getErrorMessage(error)}`)
        throw error
      }
    },
    [api, pushToast],
  )

  const saveToken = useCallback(
    async (token: string) => {
      const normalized = token.trim()
      if (!normalized) {
        pushToast("Enter an access token.")
        return false
      }
      const revision = ++tokenSaveRevisionRef.current
      try {
        const response = await fetch("/api/auth", {
          method: "POST",
          headers: { Authorization: `Bearer ${normalized}` },
        })
        if (isUnmountedRef.current || revision !== tokenSaveRevisionRef.current) return false
        if (!response.ok) throw new ApiError(response.status, await parseApiError(response))
        if (tokenRef.current !== normalized) clearHistoryCache()
        tokenRef.current = normalized
        hasRefreshedSocketAuthRef.current = false
        storeToken(normalized)
        setAuthError(undefined)
        socketRef.current?.close()
        socketRef.current = undefined
        connectSocket()
        await loadSessionPage("reset")
        await restoreSavedSession()
        pushToast("Access token saved.", "success")
        return true
      } catch (error) {
        if (isUnmountedRef.current || revision !== tokenSaveRevisionRef.current) return false
        pushToast(`Couldn't verify the access token. ${getErrorMessage(error)}`)
        connectSocket()
        return false
      }
    },
    [clearHistoryCache, connectSocket, loadSessionPage, pushToast, restoreSavedSession, storeToken],
  )

  const deleteSession = useCallback(
    async (deletedSessionId: string) => {
      if (deletingSessionsRef.current.has(deletedSessionId)) return false
      const previous = sessionsRef.current.find(session => session.id === deletedSessionId)
      const wasSelected = deletedSessionId === sessionIdRef.current
      deletingSessionsRef.current.add(deletedSessionId)
      historiesRef.current.delete(deletedSessionId)
      if (historyPreloadRef.current?.sessionId === deletedSessionId) abortHistoryPreload()
      updateSessions(current => current.filter(session => session.id !== deletedSessionId))
      if (wasSelected) newChat()
      const generation = openGenerationRef.current
      try {
        await api(`/api/sessions/${encodeURIComponent(deletedSessionId)}`, parseDeletedSession, { method: "DELETE" })
        pushToast("Conversation deleted.", "success")
        return true
      } catch (error) {
        if (previous) updateSessions(current => [...current.filter(session => session.id !== deletedSessionId), previous].sort(compareSessions))
        if (wasSelected && generation === openGenerationRef.current && sessionIdRef.current === undefined) void openSession(deletedSessionId)
        pushToast(`Couldn't delete the conversation. ${getErrorMessage(error)}`)
        return false
      } finally {
        deletingSessionsRef.current.delete(deletedSessionId)
        void refreshSessions()
      }
    },
    [abortHistoryPreload, api, newChat, openSession, pushToast, refreshSessions, updateSessions],
  )

  const updateSession = useCallback((id: string, settings: SessionSettings, previousSettings?: SessionSettings) => {
    const key = createRequestId()
    const previous = sessionsRef.current.find(session => session.id === id)
    const wasSelected = settings.archived === true && sessionIdRef.current === id
    if (wasSelected) newChat()
    const generation = openGenerationRef.current
    const baseSettings = previous ? { ...previous, ...previousSettings } : previousSettings
    if (baseSettings && !sessionBasesRef.current.has(id)) sessionBasesRef.current.set(id, baseSettings)
    sessionMutationsRef.current.push({ key, id, settings })
    updateSessions(current => current.map(session => session.id === id ? { ...session, ...settings } : session).sort(compareSessions))
    window.dispatchEvent(new CustomEvent(SESSION_CHANGE_EVENT, { detail: { id, settings, isPending: true } }))
    const delivery = (sessionWritesRef.current.get(id) ?? Promise.resolve()).then(async () => {
      try {
        let details: SessionSettings = settings
        if (settings.unread !== undefined || settings.archived !== undefined) {
          const action = settings.unread !== undefined ? settings.unread ? 'unread' : 'read' : settings.archived ? 'archive' : 'unarchive'
          await request(`/api/native/sessions/${encodeURIComponent(id)}/${action}`, { method: "POST" })
        } else {
          details = await api(`/api/sessions/${encodeURIComponent(id)}`, parseSessionDetails, {
            method: "PATCH", body: JSON.stringify(settings),
          })
        }
        const base = sessionBasesRef.current.get(id)
        if (base) sessionBasesRef.current.set(id, { ...base, ...details })
        return true
      } catch (error) {
        pushToast(`Couldn't update the conversation. ${getErrorMessage(error)}`)
        if (wasSelected && generation === openGenerationRef.current && sessionIdRef.current === undefined) void openSession(id)
        return false
      } finally {
        sessionMutationsRef.current = sessionMutationsRef.current.filter(mutation => mutation.key !== key)
        const base = sessionBasesRef.current.get(id)
        const remaining = sessionMutationsRef.current.filter(mutation => mutation.id === id)
        const next = remaining.reduce<SessionSettings>((current, mutation) => ({ ...current, ...mutation.settings }), base ? { ...(settings.title !== undefined ? { title: base.title } : {}), ...(settings.isPinned !== undefined ? { isPinned: base.isPinned } : {}), ...(settings.unread !== undefined ? { unread: base.unread } : {}), ...(settings.archived !== undefined ? { archived: base.archived ?? false } : {}) } : {})
        updateSessions(current => current.map(session => session.id === id ? { ...session, ...next } : session).sort(compareSessions))
        window.dispatchEvent(new CustomEvent(SESSION_CHANGE_EVENT, { detail: { id, settings: next, isPending: remaining.length > 0 } }))
        if (!remaining.length) { sessionBasesRef.current.delete(id); void refreshSessions() }
      }
    })
    sessionWritesRef.current.set(id, delivery)
    void delivery.then(() => { if (sessionWritesRef.current.get(id) === delivery) sessionWritesRef.current.delete(id) })
    return delivery
  }, [api, request, newChat, openSession, pushToast, refreshSessions, updateSessions])

  const abort = useCallback(async () => {
    const selectedSessionId = sessionIdRef.current
    if (!selectedSessionId || stoppingSessionId === selectedSessionId) return false
    setStoppingSessionId(selectedSessionId)
    try {
      const result = await api(
        `/api/sessions/${encodeURIComponent(selectedSessionId)}/abort`, parseAbortedRun,
        { method: "POST" },
      )
      if (result.aborted) {
        setRunningSessionIds((current) => current.filter((id) => id !== selectedSessionId))
        const active = liveAssistantRef.current
        const runId = activeRunIdsRef.current.get(selectedSessionId) ?? active?.runId
        if (runId) {
          const abortedRuns = abortedRunIdsRef.current
          abortedRuns.add(getRunKey(selectedSessionId, runId))
          if (abortedRuns.size > MAX_STALE_STREAM_KEYS) {
            const oldest = abortedRuns.values().next().value
            if (typeof oldest === "string") abortedRuns.delete(oldest)
          }
        }
        activeRunIdsRef.current.delete(selectedSessionId)
        retireLiveAssistant(selectedSessionId)
        setPendingPrompt(undefined)
        pendingPromptRef.current = undefined
        setPendingAttachments([])
        pendingAttachmentsRef.current = []
      }
      void refreshQueue()
      return result.aborted
    } catch (error) {
      pushToast(`Couldn't stop the response. ${getErrorMessage(error)}`)
      return false
    }
    finally { setStoppingSessionId(current => current === selectedSessionId ? undefined : current) }
  }, [api, pushToast, refreshQueue, retireLiveAssistant, stoppingSessionId])

  const setSearchQuery = useCallback(
    (query: string) => {
      searchQueryRef.current = query
      setSearchQueryState(query)
      cursorRef.current = undefined
      setCursor(undefined)
      void loadSessionPage("reset")
    },
    [loadSessionPage],
  )

  const clearRecoveredDraft = useCallback(() => {
    setRecoveredDraft(undefined)
    setRecoveredAttachments([])
  }, [])

  useEffect(() => {
    const timer = window.setInterval(() => {
      const held = heldQueueEditRef.current
      if (!held || document.visibilityState === "hidden") return
      void request(`/api/sessions/${encodeURIComponent(held.sessionId)}/followups/${encodeURIComponent(held.id)}`, {
        method: "PATCH", body: JSON.stringify({ isEditing: true }), signal: AbortSignal.timeout(FOLLOWUP_REQUEST_TIMEOUT_MS),
      }).then(() => {
        const current = heldQueueEditRef.current
        if (current?.sessionId === held.sessionId && current.id === held.id) return
        return request(`/api/sessions/${encodeURIComponent(held.sessionId)}/followups/${encodeURIComponent(held.id)}`, {
          method: "PATCH", body: JSON.stringify({ isEditing: false }), keepalive: true,
          signal: AbortSignal.timeout(FOLLOWUP_REQUEST_TIMEOUT_MS),
        })
      }).catch(() => undefined)
    }, 60_000)
    return () => window.clearInterval(timer)
  }, [request])

  useEffect(() => {
    isUnmountedRef.current = false
    const boot = async () => {
      let savedToken = ""
      try {
        savedToken = localStorage.getItem(TOKEN_KEY) ?? ""
      } catch {
        // The web token can still connect this tab when persistent storage is unavailable.
      }
      let accessToken = ""
      let authenticationError: unknown
      try {
        const response = await fetch("/api/web-token")
        if (!response.ok) throw new ApiError(response.status, await parseApiError(response))
        const value: unknown = await response.json()
        if (!isRecord(value) || typeof value.token !== "string") {
          throw new Error("The authentication response was invalid.")
        }
        accessToken = value.token
      } catch (error) {
        authenticationError = error
      }
      if (!accessToken && savedToken) {
        try {
          const savedResponse = await fetch("/api/auth", {
            method: "POST",
            headers: { Authorization: `Bearer ${savedToken}` },
          })
          if (!savedResponse.ok) {
            throw new ApiError(savedResponse.status, await parseApiError(savedResponse))
          }
          accessToken = savedToken
        } catch (error) {
          authenticationError = error
          if (
            error instanceof TypeError ||
            error instanceof ApiError && error.status >= 500
          ) {
            accessToken = savedToken
          }
        }
      }
      if (!accessToken) {
        setAuthError(`Authentication failed. ${getErrorMessage(authenticationError)}`)
        setIsReady(true)
        return
      }
      tokenRef.current = accessToken
      storeToken(accessToken)
      if (isUnmountedRef.current) return
      await restoreSavedSession(loadSessionPage("reset"))
      connectSocket(openGenerationRef.current)
      if (!isUnmountedRef.current) setIsReady(true)
    }
    void boot()
    return () => {
      isUnmountedRef.current = true
      openingHistoryRequestRef.current?.abort()
      abortHistoryPreload()
      historiesRef.current.clear()
      olderMessageRequestRef.current?.abort()
      olderMessageRequestRef.current = undefined
      queueRequestRef.current?.controller.abort()
      followupReceiptsRef.current.clear()
      window.clearTimeout(reconnectTimerRef.current)
      reconnectTimerRef.current = undefined
      window.clearTimeout(socketProbeTimerRef.current)
      socketProbeTimerRef.current = undefined
      socketProbeRef.current = undefined
      const socket = socketRef.current
      socketRef.current = undefined
      socket?.close()
      discardPendingReceipts()
    }
  }, [abortHistoryPreload, connectSocket, discardPendingReceipts, loadSessionPage, restoreSavedSession, storeToken])

  useEffect(() => {
    window.addEventListener("pagehide", releaseQueueEdit)
    return () => {
      window.removeEventListener("pagehide", releaseQueueEdit)
      releaseQueueEdit()
    }
  }, [releaseQueueEdit])

  useEffect(() => {
    const handlePopState = () => {
      const routeSessionId = getRouteSessionId()
      if (routeSessionId) {
        if (routeSessionId !== sessionIdRef.current) void openSession(routeSessionId)
        return
      }
      if (location.pathname === "/" && sessionIdRef.current) newChat()
    }
    window.addEventListener("popstate", handlePopState)
    return () => window.removeEventListener("popstate", handlePopState)
  }, [newChat, openSession])

  useEffect(() => {
    const poll = window.setInterval(() => {
      const selectedSessionId = sessionIdRef.current
      if (!selectedSessionId || !runningSessionIds.includes(selectedSessionId)) return
      const generation = openGenerationRef.current
      void api(
        `/api/sessions/${encodeURIComponent(selectedSessionId)}/status`, parseRunStatus,
      )
        .then((result) => {
          if (
            result.running ||
            generation !== openGenerationRef.current ||
            selectedSessionId !== sessionIdRef.current
          ) {
            return
          }
          setRunningSessionIds((current) => current.filter((id) => id !== selectedSessionId))
          activeRunIdsRef.current.delete(selectedSessionId)
          return fetchMessages(selectedSessionId, generation)
            .then(() => {
              if (
                generation !== openGenerationRef.current ||
                selectedSessionId !== sessionIdRef.current
              ) {
                return
              }
              if (pendingPromptRef.current === undefined) return
              setRecoveredDraft(pendingPromptRef.current)
              setRecoveredAttachments(pendingAttachmentsRef.current)
              setPendingPrompt(undefined)
              pendingPromptRef.current = undefined
              setPendingAttachments([])
              pendingAttachmentsRef.current = []
              pushToast("The response couldn't start. Your message was restored.")
            })
            .catch(() => {
              if (
                generation !== openGenerationRef.current ||
                selectedSessionId !== sessionIdRef.current ||
                pendingPromptRef.current === undefined
              ) {
                return
              }
              setRecoveredDraft(pendingPromptRef.current)
              setRecoveredAttachments(pendingAttachmentsRef.current)
              setPendingPrompt(undefined)
              pendingPromptRef.current = undefined
              setPendingAttachments([])
              pendingAttachmentsRef.current = []
              pushToast("The response ended, but its messages couldn't be loaded. Your message was restored.")
            })
        })
        .catch(() => undefined)
    }, RUN_POLL_INTERVAL_MS)
    return () => window.clearInterval(poll)
  }, [api, fetchMessages, pushToast, runningSessionIds])

  const retryCachedHistory = useCallback(async (signal: AbortSignal) => {
    const id = sessionIdRef.current
    const generation = openGenerationRef.current
    if (!id || !historyPreview || openingHistoryRequestRef.current) return
    try {
      const exists = await fetchMessages(id, generation, false, { preview: historyPreview, signal })
      if (!exists && !signal.aborted && id === sessionIdRef.current && generation === openGenerationRef.current) {
        newChat()
        pushToast("That conversation is no longer available.")
      }
    } catch (error) {
      if (signal.aborted || id !== sessionIdRef.current || generation !== openGenerationRef.current) return
      if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
        clearHistoryCache()
        setAuthError("Authentication failed. Sign in again to reconnect.")
      } else if (error instanceof ApiError && error.status === 404) {
        historiesRef.current.delete(id)
        newChat()
        pushToast("That conversation is no longer available.")
      }
    }
  }, [clearHistoryCache, fetchMessages, historyPreview, newChat, pushToast])

  const isCurrentSessionRunning = !!sessionId && runningSessionIds.includes(sessionId)
  const preloadIds = searchQuery.trim() ? "" : sessions
    .filter(session => session.id !== sessionId && !session.archived && !session.incognito && session.status !== "running")
    .sort((left, right) => Number(right.isPinned) - Number(left.isPinned)
      || Number(right.unread) - Number(left.unread) || right.mtime - left.mtime)
    .slice(0, PRELOAD_CONVERSATIONS)
    .map(session => session.id).join(",")

  useEffect(() => {
    if (!isReady || !isConnected || authError || isOpening || historyPreview || isSending || isCurrentSessionRunning || !preloadIds) return
    const ids = preloadIds.split(",")
    let timer: number | undefined
    let idle: number | undefined
    let disposed = false
    let pageHidden = false

    function stop() {
      window.clearTimeout(timer)
      if (idle !== undefined) window.cancelIdleCallback?.(idle)
      abortHistoryPreload()
    }

    function schedule() {
      if (disposed || pageHidden || !canPreloadHistory()) return
      window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        if (!canPreloadHistory() || disposed) return
        if (window.requestIdleCallback) idle = window.requestIdleCallback(preload, { timeout: 1_000 })
        else preload()
      }, HISTORY_PRELOAD_DELAY_MS)
    }

    function preload() {
      if (disposed || pageHidden || !canPreloadHistory() || openingHistoryRequestRef.current || historyPreloadRef.current) return
      const threshold = Date.now() - HISTORY_PRELOAD_COOLDOWN_MS
      const id = ids.find(candidate => candidate !== sessionIdRef.current &&
        (attemptedPreloadsRef.current.get(candidate) ?? 0) < threshold &&
        !cachedHistory(historiesRef.current, candidate))
      if (!id) return
      const controller = new AbortController()
      const promise = requestHistory(id, PRELOAD_TAIL, controller.signal).then(result => {
        if (controller.signal.aborted || result.sessionId !== id) return
        if (result.cacheable && !deletingSessionsRef.current.has(id)) {
          rememberHistory(historiesRef.current, id, result.messages, result.hasOlder)
        }
        return result
      }).catch(() => undefined)
      historyPreloadRef.current = { sessionId: id, controller, promise }
      void promise.then(() => {
        if (historyPreloadRef.current?.controller === controller) historyPreloadRef.current = undefined
        if (controller.signal.aborted) return
        const attempted = attemptedPreloadsRef.current
        attempted.delete(id)
        attempted.set(id, Date.now())
        if (attempted.size > MAX_PRELOAD_ATTEMPTS) {
          const oldest = attempted.keys().next().value
          if (oldest !== undefined) attempted.delete(oldest)
        }
        schedule()
      })
    }

    function connectionChanged() {
      if (canPreloadHistory()) schedule()
      else stop()
    }
    function stopForPageHide() {
      pageHidden = true
      stop()
    }
    function resumeForPageShow() {
      pageHidden = false
      schedule()
    }
    document.addEventListener("visibilitychange", connectionChanged)
    window.addEventListener("online", connectionChanged)
    window.addEventListener("offline", connectionChanged)
    window.addEventListener("pagehide", stopForPageHide)
    window.addEventListener("pageshow", resumeForPageShow)
    schedule()
    return () => {
      disposed = true
      stop()
      document.removeEventListener("visibilitychange", connectionChanged)
      window.removeEventListener("online", connectionChanged)
      window.removeEventListener("offline", connectionChanged)
      window.removeEventListener("pagehide", stopForPageHide)
      window.removeEventListener("pageshow", resumeForPageShow)
    }
  }, [abortHistoryPreload, authError, historyPreview, isConnected, isCurrentSessionRunning, isOpening,
    isReady, isSending, preloadIds, requestHistory])

  useAutoRefresh(retryCachedHistory, 10_000, isReady && !authError && !!historyPreview && !isOpening)
  useAutoRefresh(refreshSessions, SESSION_REFRESH_INTERVAL_MS, isReady)
  useAutoRefresh(refreshQueue, QUEUE_REFRESH_INTERVAL_MS, isReady && !!sessionId && !authError && !isOpening)

  return {
    isReady,
    isConnected,
    isOpening,
    isShowingCachedHistory: Boolean(historyPreview),
    isSending,
    isStopping: !!sessionId && stoppingSessionId === sessionId,
    isUpdatingQueue,
    isQueuePaused: !!queueState && queueState.sessionId === sessionId && queueState.isPaused,
    queuedMessages: queueState && queueState.sessionId === sessionId ? queueState.items : [],
    isRunning: isSending || !!sessionId && runningSessionIds.includes(sessionId),
    isLoadingSessions,
    isLoadingMore,
    authError,
    sessionId,
    pendingPrompt,
    pendingAttachments,
    recoveredDraft,
    recoveredAttachments,
    searchQuery,
    sessions,
    messages: historyPreview?.messages ?? messages,
    olderMessageState,
    liveAssistant,
    hasMore: Boolean(cursor),
    total,
    matched,
    toasts,
    setSearchQuery,
    saveToken,
    request,
    refreshSessions,
    refreshMessages,
    loadOlderMessages,
    loadMore,
    openSession,
    newChat,
    send,
    queue,
    editQueuedMessage,
    beginEditQueuedMessage,
    cancelEditQueuedMessage,
    deleteQueuedMessage,
    steerQueuedMessage,
    resumeQueue,
    upload,
    deleteSession,
    updateSession,
    abort,
    clearRecoveredDraft,
    dismissToast,
  }
}
