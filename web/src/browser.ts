import { isRecord } from "./responses.ts"
import type { BrowserTab, UseChat } from "./types"

export const OPEN_IN_BROWSER_LABEL = "Open in your browser"

export type BrowserHandoff = {
  toolCallId: string
  origin: string
  host: string
  reason?: string
}

const BROWSER_KEYS = ["Enter", "Tab", "Escape", "Backspace", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown", "Space"] as const
const MAX_SCROLL_DELTA = 4_000

export type BrowserControl =
  | { action: "click"; x: number; y: number }
  | { action: "scroll"; x: number; y: number; deltaX: number; deltaY: number }
  | { action: "type"; text: string }
  | { action: "key"; key: typeof BROWSER_KEYS[number] }
  | { action: "navigate"; url: string }
  | { action: "back" | "forward" | "reload" }

export function getBrowserKey(value: string) {
  const key = value === " " ? "Space" : value
  return BROWSER_KEYS.find(candidate => candidate === key)
}

export function browserScrollDelta(value: number) {
  return Math.max(-MAX_SCROLL_DELTA, Math.min(MAX_SCROLL_DELTA, Math.round(value)))
}

export type BrowserLibraryItem = {
  id: string
  title: string
  url: string
  favicon?: string
  detail?: string
}

export function getWebsiteUrl(value: string) {
  try {
    const url = new URL(value.trim())
    if (url.protocol === "https:" || url.protocol === "http:") return url.href
  } catch { }
}

export function getHandoffTab(tabs: BrowserTab[], origin: string) {
  const matches = tabs.filter(tab => {
    const url = getWebsiteUrl(tab.url)
    return url !== undefined && new URL(url).origin === origin
  })
  if (matches.length === 1) return matches[0]
  const active = matches.filter(tab => tab.active)
  return active.length === 1 ? active[0] : undefined
}

export function isTabResponse(value: unknown): value is { tabs: BrowserTab[] } {
  return isRecord(value) && Array.isArray(value.tabs) && value.tabs.every((tab: unknown) => {
    if (!isRecord(tab)) return false
    const { loaded, favicon, lastAccessed } = tab
    return typeof tab.targetId === "string"
      && typeof tab.url === "string"
      && typeof tab.title === "string"
      && typeof tab.active === "boolean"
      && (loaded === null || typeof loaded === "boolean")
      && (favicon == null || typeof favicon === "string")
      && (lastAccessed == null || typeof lastAccessed === "number" && Number.isFinite(lastAccessed))
  })
}

export function browserShotPath(targetId: string, sessionQuery: string) {
  return `/api/tabs/${encodeURIComponent(targetId)}/shot?fresh=true${sessionQuery}`
}

export async function readBrowserShot(request: UseChat['request'], path: string, signal: AbortSignal, etag?: string) {
  const headers = etag ? { 'If-None-Match': etag } : undefined
  const response = await request(path, { cache: 'no-store', signal, headers })
  if (response.status === 304 || signal.aborted) return
  const blob = await response.blob()
  if (signal.aborted) return
  if (!blob.type.startsWith('image/')) throw new Error('The preview was not an image.')
  const url = URL.createObjectURL(blob)
  try {
    const image = new Image()
    image.src = url
    await image.decode()
    if (!signal.aborted) return { url, etag: response.headers.get('etag') }
  } catch (error) {
    URL.revokeObjectURL(url)
    throw error
  }
  URL.revokeObjectURL(url)
}

export function getBrowserStreamUrl({ targetId, sessionId, isShowingAll = false, fps = 2 }: {
  targetId: string
  sessionId?: string
  isShowingAll?: boolean
  fps?: number
}) {
  const query = new URLSearchParams({ fps: String(fps) })
  if (sessionId) query.set("session", sessionId)
  if (isShowingAll) query.set("all", "true")
  return `/api/native/browser/tabs/${encodeURIComponent(targetId)}/stream.mjpeg?${query}`
}

export function parseBrowserLibrary(value: unknown, kind: "history" | "bookmarks"): BrowserLibraryItem[] {
  if (!isRecord(value) || !Array.isArray(value.items)) {
    throw new Error("Invalid browser library response.")
  }
  return value.items.flatMap((item: unknown) => {
    if (!isRecord(item)) return []
    const { url, title, id, faviconUrl: favicon, visitCount } = item
    if (typeof url !== "string" || !getWebsiteUrl(url)) return []
    return [{
      id: typeof id === "string" ? id : `${kind}:${url}`,
      title: typeof title === "string" && title.trim() ? title : new URL(url).hostname,
      url,
      favicon: typeof favicon === "string" && favicon ? favicon : undefined,
      detail: kind === "history" && typeof visitCount === "number" && Number.isSafeInteger(visitCount) && visitCount >= 0 ? `${visitCount} visits` : undefined,
    }]
  })
}
