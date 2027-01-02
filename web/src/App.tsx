import { APP_NAME } from './brand';
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { VirtuosoHandle } from 'react-virtuoso';
import * as stylex from '@stylexjs/stylex';
import { Check, CircleAlert, Ellipsis, Menu, SquarePen, X } from 'lucide-react';
import { AnimatePresence, MotionConfig, motion, useReducedMotion } from 'motion/react';
import { useChat } from './chat';
import { isRecord } from './responses';
import { usePushNotifications } from './notifications';
import { isIOSHomeScreenApp, navigateRelay } from './relayNavigation';
import type { ChatSession, Toast, RunOptions } from './types';
import { tokens } from './tokens.stylex';
import { Sidebar, useSidebarMetadata } from './Sidebar';
import { Composer } from './Composer';
import { Button } from './Button';
import { HAPTICS_STORAGE_KEY, HapticsContext, loadHapticsPreference } from './haptics';
import { Dialog, DialogActions, DialogDescription } from './Dialog';
import { BrowserLive } from './BrowserLive';
import type { BrowserHandoff } from './browser';
import { Settings } from './Settings';
import { SessionWorkspace, type SessionWorkspaceState } from './SessionWorkspace';
import { DiffFullscreenHost } from './DiffFullscreenHost';
import { RenameConversation, SessionMenu, type SessionMenuTarget } from './SessionMenu';
import { applyTheme, loadThemeMode, resolveTheme, loadAppearance, APPEARANCE_STORAGE_KEY, type Appearance, type ThemeMode, THEME_STORAGE_KEY, applyTextSize, loadTextSize, TEXT_SIZE_STORAGE_KEY, type Theme } from './theme';
import { ICON_STROKE, SESSION_MENU_LABEL, DELETE_CONVERSATION_TITLE, OPEN_DIALOG_SELECTOR, Sheet, BrowserIcon, DialogBackdropReset, IconButton, focusDialogSurface, resolveDialogReturnFocus, trapDialogFocus, styles as ui } from './ui';

const loadMessages = () => import('./Messages');
const Messages = lazy(() => loadMessages().then(module => ({ default: module.Messages })));
const BrowserPanel = lazy(() => import('./BrowserPanel').then(module => ({ default: module.BrowserPanel })));
const ImagePreview = lazy(() => import('./ImagePreview').then(module => ({ default: module.ImagePreview })));
const Workspace = lazy(() => import('./Workspace').then(module => ({ default: module.Workspace })));
const Artifacts = lazy(() => import('./Artifacts').then(module => ({ default: module.Artifacts })));
const ZOOM_GESTURE_EVENTS = ['gesturestart', 'gesturechange'];
const TOAST_STACK_LIMIT = 3;
const TOAST_DURATION = 3_000;
const TOAST_ERROR_DURATION = 6_000;
const TOAST_HIDDEN = { opacity: 0, y: -16, scale: .96 };
const SWIPE_AXIS_THRESHOLD = 10;
const DRAWER_SWIPE_DISTANCE = 48;
const BROWSER_SWIPE_EDGE_INSET = 24;
const DRAWER_SLIDE_SECONDS = .22;
const DRAWER_FADE_SECONDS = .12;
const DRAWER_OFFSCREEN = 'translate3d(-100%, 0, 0)';
const DRAWER_ONSCREEN = 'translate3d(0%, 0, 0)';
const HORIZONTAL_GESTURE_RATIO = 1.25;
const MOBILE_LAYOUT_QUERY = '(max-width: 820px)';
const DRAFTS_STORAGE_KEY = 'asideRelayDrafts';
const INCOGNITO_DRAFT_PREFIX = ':incognito:';
type Panel = 'settings' | 'browser' | 'workspace' | 'files';
const panelsByPath: Record<string, Panel | undefined> = { '/settings': 'settings', '/tabs': 'browser', '/workspace': 'workspace', '/files': 'files' };

function loadDrafts(): Record<string, string> {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(DRAFTS_STORAGE_KEY) ?? '{}');
    if (isRecord(value)) {
      return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => {
        const [key, draft] = entry;
        return !key.startsWith(INCOGNITO_DRAFT_PREFIX) && typeof draft === 'string' && draft.length > 0;
      }));
    }
  } catch { /* Drafts still work in memory when storage is unavailable. */ }
  return {};
}

export function App() {
  const chat = useChat();
  const sidebarMetadata = useSidebarMetadata(chat);
  const [isMobileLayout, setMobileLayout] = useState(() => matchMedia(MOBILE_LAYOUT_QUERY).matches);
  const useNativeFilePicker = isMobileLayout && matchMedia('(pointer: coarse)').matches;
  useEffect(() => {
    const media = matchMedia(MOBILE_LAYOUT_QUERY);
    const onChange = () => setMobileLayout(media.matches);
    media.addEventListener('change', onChange);
    onChange();
    return () => media.removeEventListener('change', onChange);
  }, []);
  useEffect(() => {
    // Load the renderer while the known conversation's messages are in flight.
    if (chat.sessionId && !chat.authError) void loadMessages().catch(() => {});
  }, [chat.sessionId, chat.authError]);
  const [theme, setTheme] = useState<Theme>(() => document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light');
  const [themeMode, setThemeMode] = useState(loadThemeMode);
  const [appearance, setAppearance] = useState(loadAppearance);
  const [textSize, setTextSize] = useState(loadTextSize);
  const [haptics, setHaptics] = useState(loadHapticsPreference);
  const [announcement, setAnnouncement] = useState('');
  const announcedRunRef = useRef({ sessionId: chat.sessionId, isRunning: false });
  const [isDrawer, setDrawer] = useState(false);
  const [isAddingContext, setAddingContext] = useState(false);
  const [menuSession, setMenuSession] = useState<SessionMenuTarget>();
  const [renameTarget, setRenameTarget] = useState<Pick<ChatSession, 'id' | 'title'>>();
  const [panel, setPanel] = useState<Panel | undefined>(() => panelsByPath[location.pathname]);
  const [filesSessionId, setFilesSessionId] = useState<string | undefined>(() => new URLSearchParams(location.search).get('session') ?? undefined);
  const [runOptions, setRunOptions] = useState<RunOptions>();
  const [workspaceState, setWorkspaceState] = useState<SessionWorkspaceState>();
  const [sidechat, setSidechat] = useState<{ messageId: string; text: string }>();
  const [sidechatPrompt, setSidechatPrompt] = useState('');
  const [isStartingSidechat, setStartingSidechat] = useState(false);
  const [browserTarget, setBrowserTarget] = useState<string | BrowserHandoff>();
  const [handoffResponse, setHandoffResponse] = useState<{ key: string; status: 'sending' | 'ended' | 'error' }>();
  const [handoffSelection, setHandoffSelection] = useState<{ key: string; targetId: string }>();
  const handoffRequestRef = useRef(false);
  const [deleteTarget, setDeleteTarget] = useState<Pick<ChatSession, 'id' | 'title'>>();
  const [zoom, setZoom] = useState<string>();
  const [drafts, setDrafts] = useState(loadDrafts);
  const [revision, setRevision] = useState(0);
  const draftKey = runOptions?.mode === 'incognito'
    ? INCOGNITO_DRAFT_PREFIX + (chat.sessionId ?? '')
    : chat.sessionId ?? ':new';
  const draft = drafts[draftKey] ?? '';
  useLayoutEffect(() => {
    try {
      const saved = Object.entries(drafts).filter(([key]) => !key.startsWith(INCOGNITO_DRAFT_PREFIX));
      if (saved.length) sessionStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify(Object.fromEntries(saved)));
      else sessionStorage.removeItem(DRAFTS_STORAGE_KEY);
    } catch { /* Drafts still work in memory when storage is unavailable. */ }
  }, [drafts]);
  function setDraft(update: string | ((current: string) => string)) {
    setDrafts(current => {
      const next = typeof update === 'function' ? update(current[draftKey] ?? '') : update;
      if (next) return { ...current, [draftKey]: next };
      if (!(draftKey in current)) return current;
      const remaining = { ...current };
      delete remaining[draftKey];
      return remaining;
    });
  }
  const [keyboardSize, setKeyboardSize] = useState<'closed' | 'normal' | 'compact'>('closed');
  const [composerActivitySlot, setComposerActivitySlot] = useState<HTMLDivElement | null>(null);
  const [localToasts, setLocalToasts] = useState<Toast[]>([]);
  const localToastIdRef = useRef(0);
  const listRef = useRef<VirtuosoHandle>(null);
  const [canJump, setCanJump] = useState(false);
  const viewportRef = useRef<HTMLDivElement>(null);
  const transcriptRef = useRef<HTMLDivElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  const hasTranscript = chat.messages.length > 0 || chat.pendingDraft !== undefined || chat.isRunning || !!chat.liveAssistant?.text;
  const hasFloatingDock = isMobileLayout && hasTranscript && !chat.authError;
  const effectiveFilesSessionId = filesSessionId ?? chat.sessionId;
  const workspaceTitle = workspaceState?.sessionId === chat.sessionId ? workspaceState?.title : undefined;
  const sessionTitle = chat.sessions.find(session => session.id === chat.sessionId)?.title || workspaceTitle || (chat.sessionId ? 'Conversation' : 'New chat');
  const toasts = [...chat.toasts, ...localToasts].sort((first, second) => first.createdAt - second.createdAt);

  function changeAtBottom(isAtBottom: boolean) { setCanJump(!isAtBottom); }

  useLayoutEffect(() => {
    const transcript = transcriptRef.current;
    const dock = dockRef.current;
    if (!hasFloatingDock || !transcript || !dock) return;
    let height = -1;
    const measureDock = () => {
      const nextHeight = Math.ceil(dock.getBoundingClientRect().height);
      if (nextHeight === height) return;
      height = nextHeight;
      transcript.style.setProperty('--chat-dock-height', height + 'px');
    };
    measureDock();
    const observer = new ResizeObserver(measureDock);
    observer.observe(dock);
    return () => {
      observer.disconnect();
      transcript.style.removeProperty('--chat-dock-height');
    };
  }, [hasFloatingDock]);

  const notify = useCallback((message: string, kind: 'success' | 'error' = 'success') => {
    const id = `local:${++localToastIdRef.current}`; setLocalToasts(current => [...current, { id, createdAt: Date.now(), message, tone: kind }]);
  }, []);
  const notifications = usePushNotifications(chat, notify);
  const dismissToast = useCallback((id: string) => { chat.dismissToast(id); setLocalToasts(current => current.filter(toast => toast.id !== id)); }, [chat.dismissToast]);
  function changeTextSize(size: number) {
    applyTextSize(size); setTextSize(size);
    try { localStorage.setItem(TEXT_SIZE_STORAGE_KEY, String(size)); }
    catch { notify('Text size changed, but your browser could not save the preference.', 'error'); }
  }
  function changeThemeMode(mode: ThemeMode) {
    const next = resolveTheme(mode);
    applyTheme(next, appearance); setTheme(next); setThemeMode(mode);
    try { localStorage.setItem(THEME_STORAGE_KEY, mode); }
    catch { notify('Theme changed, but your browser could not save the preference.', 'error'); }
  }
  function changeAppearance(next: Appearance) {
    applyTheme(theme, next); setAppearance(next);
    try { localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify(next)); }
    catch { notify('Appearance changed, but your browser could not save the preference.', 'error'); }
  }
  useEffect(() => {
    if (themeMode !== 'system') return;
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const update = () => { const next = resolveTheme('system'); applyTheme(next, appearance); setTheme(next); };
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, [themeMode, appearance]);
  function newChat() { chat.newChat(); setRunOptions(undefined); setRevision(value => value + 1); setDrawer(false); setMenuSession(undefined); setAddingContext(false); changeAtBottom(true); }
  function newIncognitoChat() { newChat(); setRunOptions({ mode: 'incognito' }); }
  function resetConversationView() { setRunOptions(undefined); setRevision(value => value + 1); setDrawer(false); setMenuSession(undefined); setAddingContext(false); changeAtBottom(true); }
  function openSession(id: string) { if (id !== chat.sessionId || chat.isShowingCachedHistory && !chat.isOpening) void chat.openSession(id); resetConversationView(); }
  async function openAgentSession(id: string, signal: AbortSignal) {
    if (await chat.openSession(id, true, { keepCurrentOnFailure: true, signal })) resetConversationView();
  }
  function openContextPicker() {
    setDrawer(false);
    setMenuSession(undefined);
    setAddingContext(true);
  }
  function openPanel(next: Panel, target?: string | BrowserHandoff) { const sessionId = typeof target === 'string' ? target : chat.sessionId; const path = next === 'browser' ? '/tabs' : next === 'files' && sessionId ? '/files?session=' + encodeURIComponent(sessionId) : '/' + next; setBrowserTarget(next === 'browser' ? target : undefined); if (next === 'files') setFilesSessionId(sessionId); setPanel(next); setDrawer(false); if (panel) history.replaceState({ panel: next }, '', path); else navigateRelay(path, { panel: next }); }
  function closePanel() { setPanel(undefined); setBrowserTarget(undefined); history.replaceState({}, '', chat.sessionId ? '/c/' + encodeURIComponent(chat.sessionId) : '/'); }
  function composeContext({ text }: { messageId: string; text: string }) { setDraft(current => `${text.split('\n').map(line => '> ' + line).join('\n')}\n\n${current}`); requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('#draft')?.focus({ preventScroll: true })); }
  function askSidechat(context: { messageId: string; text: string }) { setSidechatPrompt(''); setSidechat(context); }
  async function startSidechat() {
    if (!sidechat || !chat.sessionId || !sidechatPrompt.trim() || isStartingSidechat) return;
    setStartingSidechat(true);
    try {
      const response = await chat.request(`/api/native/sessions/${encodeURIComponent(chat.sessionId)}/command`, {
        method: 'POST', body: JSON.stringify({ command: 'sidechat', prompt: sidechatPrompt.trim(), quote: sidechat.text }),
      });
      const value: unknown = await response.json();
      const result = isRecord(value) && isRecord(value.result) ? value.result : undefined;
      const id = result && typeof result.id === 'string' ? result.id : undefined;
      if (!id) throw new Error('Aside did not return a side chat.');
      setSidechat(undefined); setSidechatPrompt(''); openSession(id); void chat.refreshSessions();
    } catch { notify('Could not start the side chat. Your message is still here.', 'error'); }
    finally { setStartingSidechat(false); }
  }

  useEffect(() => {
    const recovered = chat.recoveredDraft;
    if (!recovered) return;
    if (recovered.prompt) setDraft(current => current ? current + '\n\n' + recovered.prompt : recovered.prompt);
    chat.clearRecoveredDraft();
  }, [chat.recoveredDraft, chat.clearRecoveredDraft]);
  useEffect(() => {
    const previous = announcedRunRef.current;
    setAnnouncement(chat.isRunning ? 'Response in progress.' : previous.isRunning && previous.sessionId === chat.sessionId ? 'Response ended.' : '');
    announcedRunRef.current = { sessionId: chat.sessionId, isRunning: chat.isRunning };
  }, [chat.isRunning, chat.sessionId]);
  useEffect(() => {
    const preventZoom = (event: Event) => event.preventDefault();
    ZOOM_GESTURE_EVENTS.forEach(event => document.addEventListener(event, preventZoom, { passive: false }));
    return () => ZOOM_GESTURE_EVENTS.forEach(event => document.removeEventListener(event, preventZoom));
  }, []);
  useEffect(() => {
    let swipe: { id: number; x: number; y: number; horizontal: boolean } | undefined;
    function startSwipe(event: TouchEvent) {
      swipe = undefined;
      const target = event.target;
      if (event.touches.length !== 1 || !(target instanceof Element) || !isMobileLayout) return;
      const touch = event.touches[0];
      if (!isIOSHomeScreenApp() && (touch.clientX < BROWSER_SWIPE_EDGE_INSET || touch.clientX >= window.innerWidth - BROWSER_SWIPE_EDGE_INSET)) return;
      if (target.closest('input:not([data-haptic-target]), textarea, select, [contenteditable="true"], [data-selectable="true"], [aria-label="Live browser preview"], [popover], [data-message-menu]') || horizontalScroller(target)) return;
      const dialog = target.closest('dialog, [data-app-dialog]');
      if (dialog ? dialog.getAttribute('aria-label') !== 'Conversation menu' : !target.closest('main[aria-label="Chat"]')) return;
      swipe = { id: touch.identifier, x: touch.clientX, y: touch.clientY, horizontal: false };
    }
    function moveSwipe(event: TouchEvent) {
      if (!swipe) return;
      if (event.touches.length !== 1) { swipe = undefined; return; }
      const touch = [...event.touches].find(touch => touch.identifier === swipe?.id);
      if (!touch) return;
      const dx = Math.abs(touch.clientX - swipe.x);
      const dy = Math.abs(touch.clientY - swipe.y);
      if (!swipe.horizontal) {
        if (Math.max(dx, dy) < SWIPE_AXIS_THRESHOLD) return;
        if (dx <= dy * HORIZONTAL_GESTURE_RATIO) { swipe = undefined; return; }
        swipe.horizontal = true;
      }
      if (event.cancelable) event.preventDefault();
    }
    function finishSwipe(event: TouchEvent) {
      const current = swipe; swipe = undefined;
      if (!current?.horizontal || event.type === 'touchcancel') return;
      const touch = [...event.changedTouches].find(touch => touch.identifier === current.id);
      if (!touch) return;
      const dx = touch.clientX - current.x;
      if (Math.abs(dx) < DRAWER_SWIPE_DISTANCE || document.querySelector('[popover]:popover-open, [data-message-menu]:not([hidden])')) return;
      if (dx > 0 && !isDrawer && !document.querySelector(OPEN_DIALOG_SELECTOR)) setDrawer(true);
      else if (dx < 0 && isDrawer) { setMenuSession(undefined); setDrawer(false); }
    }
    function preventHorizontalNavigation(event: WheelEvent) {
      if (event.ctrlKey || Math.abs(event.deltaX) <= Math.abs(event.deltaY) * HORIZONTAL_GESTURE_RATIO) return;
      const scroller = event.target instanceof Element ? horizontalScroller(event.target) : undefined;
      if (scroller && (event.deltaX < 0 ? scroller.scrollLeft > 0 : scroller.scrollLeft + scroller.clientWidth < scroller.scrollWidth - 1)) return;
      if (event.cancelable) event.preventDefault();
    }
    function horizontalScroller(target: Element) {
      for (let element: Element | null = target; element; element = element.parentElement) {
        if (element.scrollWidth > element.clientWidth + 1 && /^(auto|scroll)$/.test(getComputedStyle(element).overflowX)) return element;
      }
    }
    document.addEventListener('touchstart', startSwipe, { passive: true, capture: true });
    document.addEventListener('touchmove', moveSwipe, { passive: false, capture: true });
    document.addEventListener('touchend', finishSwipe, true);
    document.addEventListener('touchcancel', finishSwipe, true);
    document.addEventListener('wheel', preventHorizontalNavigation, { passive: false, capture: true });
    return () => {
      document.removeEventListener('touchstart', startSwipe, true);
      document.removeEventListener('touchmove', moveSwipe, true);
      document.removeEventListener('touchend', finishSwipe, true);
      document.removeEventListener('touchcancel', finishSwipe, true);
      document.removeEventListener('wheel', preventHorizontalNavigation, true);
    };
  }, [isDrawer, isMobileLayout]);
  useEffect(() => {
    const onPop = () => { setPanel(panelsByPath[location.pathname]); setBrowserTarget(undefined); setFilesSessionId(new URLSearchParams(location.search).get('session') ?? undefined); setDrawer(false); setMenuSession(undefined); setAddingContext(false); };
    window.addEventListener('popstate', onPop); return () => window.removeEventListener('popstate', onPop);
  }, []);
  useEffect(() => {
    if (!chat.isReady || !('serviceWorker' in navigator)) return;
    function openNotification(event: MessageEvent<unknown>) {
      const data: unknown = event.data;
      if (!isRecord(data) || data.type !== 'open-conversation') return;
      const { url } = data;
      if (typeof url !== 'string') return;
      let target: URL;
      try { target = new URL(url, location.origin); } catch { return; }
      if (target.origin !== location.origin || !/^\/c\/[A-Za-z0-9]{12,32}$/.test(target.pathname)) return;
      if (location.pathname !== target.pathname) navigateRelay(target.pathname);
      setPanel(undefined); setBrowserTarget(undefined); setDrawer(false); setMenuSession(undefined); setRenameTarget(undefined); setDeleteTarget(undefined); setZoom(undefined);
      openSession(target.pathname.slice(3));
      event.ports[0]?.postMessage(target.pathname);
    }
    navigator.serviceWorker.addEventListener('message', openNotification);
    return () => navigator.serviceWorker.removeEventListener('message', openNotification);
  }, [chat.isReady, chat.openSession]);
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    let expandedHeight = window.innerHeight;
    let restingViewportHeight = viewport.height;
    let viewportWidth = window.innerWidth;
    let keyboardOpen = false;
    let blurTimer = 0;
    let lastLayout: { height: number; top: number; accessory: boolean } | undefined;
    let frame = 0;
    let settleTimers: number[] = [];
    const resize = () => {
      const root = viewportRef.current;
      if (!root) return;
      const hasDraftFocus = document.activeElement?.id === 'draft';
      const layoutHeight = Math.max(window.innerHeight, document.documentElement.clientHeight);
      if (window.innerWidth !== viewportWidth) {
        expandedHeight = layoutHeight;
        restingViewportHeight = layoutHeight;
        viewportWidth = window.innerWidth;
        keyboardOpen = false;
      }
      else expandedHeight = Math.max(expandedHeight, layoutHeight);
      const hasMobileDraftFocus = hasDraftFocus && matchMedia('(pointer: coarse)').matches;
      if (!hasMobileDraftFocus && !keyboardOpen) restingViewportHeight = viewport.height;
      // iOS can blur the field before the keyboard finishes releasing the viewport.
      const occludedHeight = expandedHeight - viewport.height;
      const isKeyboardVisible = hasMobileDraftFocus ? occludedHeight > 150 : keyboardOpen && viewport.height < restingViewportHeight - 1;
      keyboardOpen = isKeyboardVisible;
      const height = isKeyboardVisible ? viewport.height : 0;
      const top = isKeyboardVisible ? viewport.offsetTop : 0;
      const accessory = hasMobileDraftFocus && !isKeyboardVisible;
      if (lastLayout?.height === height && lastLayout.top === top && lastLayout.accessory === accessory) return;
      lastLayout = { height, top, accessory };
      setKeyboardSize(!isKeyboardVisible ? 'closed' : viewport.height < 280 ? 'compact' : 'normal');
      if (isKeyboardVisible) {
        root.style.height = viewport.height + 'px';
        root.style.top = viewport.offsetTop + 'px';
      } else {
        root.style.removeProperty('height');
        root.style.removeProperty('top');
      }
      root.style.setProperty('--keyboard-tools-display', isKeyboardVisible ? 'flex' : 'none');
      root.style.setProperty('--chat-browser-display', isKeyboardVisible ? 'none' : 'flex');
      if (isKeyboardVisible) root.style.setProperty('--composer-bottom-padding', '6px');
      // iOS can show its hardware-keyboard toolbar without resizing the visual viewport.
      else if (accessory) root.style.setProperty('--composer-bottom-padding', 'max(64px, env(safe-area-inset-bottom))');
      else root.style.removeProperty('--composer-bottom-padding');
    };
    const scheduleResize = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(resize);
      settleTimers.forEach(window.clearTimeout);
      settleTimers = [100, 350].map(delay => window.setTimeout(resize, delay));
    };
    const onFocusOut = (event: FocusEvent) => {
      if (!(event.target instanceof HTMLElement) || event.target.id !== 'draft') return;
      scheduleResize();
      // Some iOS versions leave the old viewport dimensions in place after dismissal.
      window.clearTimeout(blurTimer);
      blurTimer = window.setTimeout(() => {
        if (document.activeElement?.id !== 'draft') { keyboardOpen = false; resize(); }
      }, 500);
    };
    const onVisibilityChange = () => { if (document.visibilityState === 'visible') scheduleResize(); };
    resize(); viewport.addEventListener('resize', scheduleResize); viewport.addEventListener('scroll', scheduleResize);
    window.addEventListener('resize', scheduleResize); window.addEventListener('orientationchange', scheduleResize);
    window.addEventListener('focus', scheduleResize); window.addEventListener('pageshow', scheduleResize);
    document.addEventListener('focusin', scheduleResize); document.addEventListener('focusout', onFocusOut); document.addEventListener('input', scheduleResize);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      cancelAnimationFrame(frame); settleTimers.forEach(window.clearTimeout); window.clearTimeout(blurTimer);
      viewport.removeEventListener('resize', scheduleResize); viewport.removeEventListener('scroll', scheduleResize);
      window.removeEventListener('resize', scheduleResize); window.removeEventListener('orientationchange', scheduleResize);
      window.removeEventListener('focus', scheduleResize); window.removeEventListener('pageshow', scheduleResize);
      document.removeEventListener('focusin', scheduleResize); document.removeEventListener('focusout', onFocusOut); document.removeEventListener('input', scheduleResize);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  const suspensionTitle = workspaceState?.sessionId === chat.sessionId ? workspaceState?.suspension?.title : undefined;
  const reportedHandoff = workspaceState?.sessionId === chat.sessionId && !chat.isOpening && !chat.authError ? workspaceState?.browserHandoff : undefined;
  const handoffKey = reportedHandoff ? `${chat.sessionId}:${reportedHandoff.toolCallId}` : undefined;
  const handoffStatus = handoffResponse?.key === handoffKey ? handoffResponse?.status : undefined;
  const activeHandoff = handoffStatus === 'ended' ? undefined : reportedHandoff;
  const openedHandoff = typeof browserTarget === 'object' ? browserTarget : undefined;
  const handoffError = handoffStatus === 'error' ? 'Could not end the handoff. Try again if it is still active.' : undefined;
  const rememberedHandoffTarget = openedHandoff && handoffSelection?.key === handoffKey ? handoffSelection?.targetId : undefined;
  const rememberHandoffTarget = useCallback((targetId: string) => {
    if (handoffKey) setHandoffSelection({ key: handoffKey, targetId });
  }, [handoffKey]);

  async function endBrowserHandoff(handBack: boolean) {
    if (!chat.sessionId || !activeHandoff || !handoffKey || handoffRequestRef.current) return;
    handoffRequestRef.current = true;
    setHandoffResponse({ key: handoffKey, status: 'sending' });
    try {
      await chat.request(`/api/native/sessions/${encodeURIComponent(chat.sessionId)}/command`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command: 'end-browser-handoff', toolCallId: activeHandoff.toolCallId, handBack }),
        signal: AbortSignal.timeout(20_000),
      });
      setHandoffResponse({ key: handoffKey, status: 'ended' });
      notify(handBack ? 'Tab handed back to Aside.' : 'Browser handoff dismissed.');
    } catch {
      setHandoffResponse({ key: handoffKey, status: 'error' });
    } finally {
      handoffRequestRef.current = false;
    }
  }

  const isReconnecting = chat.isReady && !chat.isConnected && !chat.authError;
  const statusText = suspensionTitle ?? (activeHandoff ? 'Your turn in the browser' : isReconnecting ? 'Reconnecting…'
    : chat.isShowingCachedHistory ? chat.isOpening ? 'Updating…' : 'Cached messages'
    : runOptions?.mode === 'incognito' && !chat.sessionId ? 'Incognito'
    : chat.isRunning ? 'Working…'
    : workspaceState?.sessionId === chat.sessionId && workspaceState?.status === 'errored' ? 'Task failed' : APP_NAME);

  const browserPreview = chat.sessionId && chat.isReady && !chat.isOpening && !chat.isShowingCachedHistory && !chat.authError && !activeHandoff && (
    <BrowserLive key={chat.sessionId} sessionId={chat.sessionId} request={chat.request} compact={isMobileLayout}
      isBrowserOpen={panel === 'browser'} isVisible={!panel && !isDrawer && !menuSession && !deleteTarget && !zoom}
      onOpen={targetId => openPanel('browser', targetId)} />
  );

  return <HapticsContext.Provider value={haptics === true}><MotionConfig reducedMotion="user"><div ref={viewportRef} {...stylex.props(styles.app)}><DialogBackdropReset />
    {!isMobileLayout && <div {...stylex.props(styles.desktopSidebar)}><Sidebar chat={chat} drafts={drafts} metadata={sidebarMetadata} onNew={newChat} onNewIncognito={newIncognitoChat} onOpen={openSession} onSettings={() => openPanel('settings')} onBrowser={() => openPanel('browser')} onMenu={setMenuSession} /></div>}
    <main aria-label="Chat" {...stylex.props(styles.main)}>
      <div className="sr-only" role="status" aria-atomic="true">{announcement}</div>
      <header id="header" {...stylex.props(styles.header)}>
        <div {...stylex.props(styles.headerLeft)}><span {...stylex.props(ui.glass, styles.mobileMenu)}><IconButton haptic label="Open conversations" style={{ width: 40, height: 40 }} aria-haspopup="dialog" aria-expanded={isDrawer} onClick={() => setDrawer(true)}><Menu size={24} strokeWidth={ICON_STROKE} aria-hidden="true" /></IconButton></span><div {...stylex.props(styles.heading)}><span title={sessionTitle} {...stylex.props(styles.title)}>{sessionTitle}</span><span role={isReconnecting && !suspensionTitle ? 'status' : undefined} {...stylex.props(styles.subtitle)}>{statusText}</span></div></div>
        <div {...stylex.props(ui.glass, styles.headerActions)}><IconButton haptic label="New chat" style={{ height: 40 }} onClick={newChat}><SquarePen size={23} strokeWidth={ICON_STROKE} aria-hidden="true" /></IconButton>{chat.sessionId && !chat.authError && <IconButton haptic disabled={!chat.isReady || chat.isOpening} label={SESSION_MENU_LABEL} style={{ height: 40 }} aria-haspopup="menu" aria-expanded={menuSession?.id === chat.sessionId} onClick={event => { const id = chat.sessionId; if (menuSession) setMenuSession(undefined); else if (id) setMenuSession({ id, title: sessionTitle, anchor: event.currentTarget }); }}><Ellipsis aria-hidden="true" size={23} strokeWidth={ICON_STROKE} /></IconButton>}</div>
      </header>
      {chat.authError && <div role="alert" {...stylex.props(styles.notice)}><span>Connect to load your conversations.</span><button {...stylex.props(styles.noticeAction)} onClick={() => openPanel('settings')}>Settings</button></div>}
      {isReconnecting && suspensionTitle && <div role="status" className="sr-only">Reconnecting…</div>}
      <div ref={transcriptRef} {...stylex.props(styles.scrollRegion, hasFloatingDock && styles.scrollBehindDock)}>
        {(chat.isOpening && !chat.isShowingCachedHistory) || !chat.isReady ? <ConversationLoading /> : hasTranscript ? <Suspense fallback={<ConversationLoading />}><Messages key={chat.sessionId} chat={chat} stabilizeScroll={isMobileLayout} showJump={canJump && keyboardSize !== 'compact'} listRef={listRef} onAtBottomChange={changeAtBottom} notify={notify} onZoom={setZoom} onOpenSession={openSession} onComposeContext={composeContext} onAskSidechat={chat.isShowingCachedHistory ? undefined : askSidechat} agentIds={workspaceState?.sessionId === chat.sessionId ? workspaceState?.agents.map(agent => agent.id) : undefined} /></Suspense> : <div {...stylex.props(styles.empty)}><h1 {...stylex.props(styles.emptyTitle)}>What’s on your mind?</h1></div>}
        {!isMobileLayout && browserPreview}
      </div>
      <div id="chat-dock" ref={dockRef} {...stylex.props(styles.dock, hasFloatingDock && styles.floatingDock)}>
        {activeHandoff && <section aria-label="Browser handoff" {...stylex.props(styles.handoffCard)}>
          <div {...stylex.props(styles.handoffHeading)}><BrowserIcon size={17} /><strong>Your turn in {activeHandoff.host}</strong></div>
          {activeHandoff.reason && <p {...stylex.props(styles.handoffCopy)}>{activeHandoff.reason}</p>}
          {handoffError && <p role="alert" {...stylex.props(styles.handoffCopy)}>{handoffError}</p>}
          <div {...stylex.props(styles.handoffActions)} onMouseDown={event => {
            // Keep the composer from resizing and moving the action before the click lands.
            if (event.button === 0 && document.activeElement?.id === 'draft') event.preventDefault();
          }}>
            <Button size="compact" variant="primary" aria-haspopup="dialog" disabled={handoffStatus === 'sending'} onClick={() => openPanel('browser', activeHandoff)}>Take over</Button>
            <Button size="compact" disabled={handoffStatus === 'sending'} onClick={() => void endBrowserHandoff(true)}>Hand back</Button>
            <Button size="compact" disabled={handoffStatus === 'sending'} onClick={() => void endBrowserHandoff(false)}>Cancel handoff</Button>
          </div>
        </section>}
        {isMobileLayout && browserPreview}
        {chat.isReady && !chat.isOpening && !chat.isShowingCachedHistory && !chat.authError && <SessionWorkspace chat={chat} notify={notify} onOpenSession={openAgentSession} onOutputs={() => openPanel('files')} onStateChange={setWorkspaceState} compactToolbarTarget={keyboardSize === 'closed' ? null : composerActivitySlot} largeText={textSize >= 175} />}
        <Composer runOptions={runOptions} chat={chat} onBrowser={() => openPanel('browser')} draft={draft} draftKey={draftKey} setDraft={setDraft} revision={revision} notify={notify} textSize={textSize} uiFont={appearance.uiFont} keyboardSize={keyboardSize} activitySlotRef={setComposerActivitySlot}
          useNativeFilePicker={useNativeFilePicker} isAddingContext={isAddingContext && !chat.authError} onOpenContext={openContextPicker} onCloseContext={() => setAddingContext(false)} />
      </div>
    </main>
    {isDrawer && <Drawer onClose={() => { setMenuSession(undefined); setDrawer(false); }}><Sidebar chat={chat} drafts={drafts} metadata={sidebarMetadata} isDrawer onClose={() => { setMenuSession(undefined); setDrawer(false); }} onNew={newChat} onNewIncognito={newIncognitoChat} onOpen={openSession} onSettings={() => openPanel('settings')} onBrowser={() => openPanel('browser')} onAddContext={useNativeFilePicker && chat.isReady && !chat.authError ? openContextPicker : undefined} onMenu={setMenuSession} /></Drawer>}
    <AnimatePresence mode="wait">
      {panel === 'settings' ? <Dialog key="settings" title="Settings" onClose={closePanel}>
        <Settings chat={chat} notifications={notifications} notify={notify} isDarkMode={theme === 'dark'} onThemeToggle={() => changeThemeMode(theme === 'light' ? 'dark' : 'light')} themeMode={themeMode} onThemeModeChange={changeThemeMode} appearance={appearance} onAppearanceChange={changeAppearance} textSize={textSize} onTextSizeChange={changeTextSize} onWorkspace={() => openPanel('workspace')} haptics={haptics} onHapticsChange={enabled => {
          setHaptics(enabled);
          try { localStorage.setItem(HAPTICS_STORAGE_KEY, enabled ? 'on' : 'off'); }
          catch { /* Keep the preference for this page when storage is unavailable. */ }
        }} />
      </Dialog> : panel === 'browser' ? <Sheet key={`browser:${chat.sessionId ?? "new"}:${openedHandoff?.toolCallId ?? browserTarget ?? "all"}`} title="Browser" isWide onClose={closePanel}>
        <Suspense fallback={<PanelLoading>Loading browser…</PanelLoading>}>
          <BrowserPanel initialTargetId={typeof browserTarget === 'string' ? browserTarget : rememberedHandoffTarget}
            handoff={openedHandoff} isHandoffActive={openedHandoff?.toolCallId === activeHandoff?.toolCallId}
            isHandingBack={handoffStatus === 'sending'} handoffError={handoffError} onHandoffTargetSelected={rememberHandoffTarget} onHandBack={() => void endBrowserHandoff(true)}
            sessionId={chat.sessionId} request={chat.request} notify={notify} onClose={closePanel} onStart={prompt => {
            closePanel();
            setDraft(current => current.trim() ? `${current}\n\n${prompt}` : prompt);
          }} />
        </Suspense>
      </Sheet> : panel === 'workspace' ? <Suspense key="workspace" fallback={<Dialog title="Workspace & preferences" onClose={closePanel}><DialogDescription>Loading workspace…</DialogDescription></Dialog>}>
        <Workspace chat={chat} notify={notify} onClose={closePanel} onOpenSession={id => { closePanel(); openSession(id); }} onNewProjectChat={projectId => { closePanel(); newChat(); setRunOptions({ projectId }); }} />
      </Suspense> : panel === 'files' && effectiveFilesSessionId ? <Suspense key={effectiveFilesSessionId} fallback={<Dialog title="Files & outputs" onClose={closePanel}><DialogDescription>Loading files…</DialogDescription></Dialog>}>
        <Artifacts sessionId={effectiveFilesSessionId} request={chat.request} notify={notify} onZoom={setZoom} onClose={closePanel} />
      </Suspense> : undefined}
    </AnimatePresence>
    {menuSession && !chat.authError && <SessionMenu key={menuSession.id} target={menuSession} chat={chat} onClose={() => setMenuSession(undefined)} notify={notify} onRename={setRenameTarget} onDelete={setDeleteTarget} onFiles={id => openPanel('files', id)} />}
    <AnimatePresence>{sidechat && <Dialog key="sidechat" title="Ask in side chat" onClose={() => { if (!isStartingSidechat) setSidechat(undefined); }}><blockquote {...stylex.props(styles.sidechatQuote)}>{sidechat.text}</blockquote><label {...stylex.props(styles.sidechatLabel)}>Message<textarea autoFocus rows={3} value={sidechatPrompt} disabled={isStartingSidechat} onChange={event => setSidechatPrompt(event.currentTarget.value)} {...stylex.props(ui.field)} /></label><DialogActions><Button disabled={isStartingSidechat} onClick={() => setSidechat(undefined)}>Cancel</Button><Button variant="primary" disabled={isStartingSidechat || !sidechatPrompt.trim()} onClick={() => { void startSidechat(); }}>{isStartingSidechat ? 'Starting…' : 'Send'}</Button></DialogActions></Dialog>}</AnimatePresence>
    <DiffFullscreenHost key={`diff:${chat.sessionId ?? 'new'}`} notify={notify} />
    <AnimatePresence>{renameTarget && <RenameConversation key={renameTarget.id} session={renameTarget} chat={chat} onClose={() => setRenameTarget(undefined)} />}</AnimatePresence>
    <AnimatePresence>{deleteTarget && <Dialog key={deleteTarget.id} title={DELETE_CONVERSATION_TITLE} initialFocus={() => document.querySelector<HTMLElement>('[data-app-dialog] button[data-cancel]')} onClose={() => setDeleteTarget(undefined)}><p {...stylex.props(styles.deleteTitle)}>{deleteTarget.title}</p><DialogDescription>This also deletes the original conversation and its files in Aside. This cannot be undone.</DialogDescription><DialogActions><Button data-cancel="" onClick={() => setDeleteTarget(undefined)}>Cancel</Button><Button variant="danger" onClick={() => { setDeleteTarget(undefined); setDrawer(false); void chat.deleteSession(deleteTarget.id); }}>Delete</Button></DialogActions></Dialog>}</AnimatePresence>
    <AnimatePresence>{zoom && <Suspense key={zoom} fallback={<Sheet title="Image preview" onClose={() => setZoom(undefined)}><PanelLoading>Loading image…</PanelLoading></Sheet>}><ImagePreview src={zoom} onClose={() => setZoom(undefined)} /></Suspense>}</AnimatePresence>
    <ToastStack toasts={toasts} onDismiss={dismissToast} />
  </div></MotionConfig></HapticsContext.Provider>;
}

function PanelLoading({ children }: { children: string }) {
  return <p {...stylex.props(styles.panelLoading)} role="status">{children}</p>;
}

function ConversationLoading() {
  const shouldReduceMotion = useReducedMotion();
  return <div role="region" aria-label="Conversation" aria-busy="true" {...stylex.props(styles.conversationLoading)}>
    <span className="sr-only" role="status">Loading messages…</span>
    <motion.div aria-hidden="true" {...stylex.props(styles.messageSkeleton)} animate={shouldReduceMotion ? undefined : { opacity: [.45, .8, .45] }} transition={{ duration: 1.5, repeat: Infinity, ease: 'easeInOut' }}>
      {[88, 72, 48].map(width => <div key={width} style={{ width: `${width}%` }} {...stylex.props(styles.skeletonLine)} />)}
    </motion.div>
  </div>;
}

function ToastStack({ toasts, onDismiss }: { toasts: Toast[]; onDismiss: (id: string) => void }) {
  const stackRef = useRef<HTMLDivElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const shouldReduceMotion = useReducedMotion();
  const visibleToasts = toasts.slice(-TOAST_STACK_LIMIT);
  const [portalTarget, setPortalTarget] = useState<HTMLElement>(() => document.body);
  useLayoutEffect(() => {
    const updateTarget = () => setPortalTarget([...document.querySelectorAll<HTMLElement>(OPEN_DIALOG_SELECTOR)].at(-1) ?? document.body);
    updateTarget();
    const observer = new MutationObserver(updateTarget);
    observer.observe(document.body, { attributes: true, attributeFilter: ['open', 'data-open'], childList: true, subtree: true });
    return () => observer.disconnect();
  }, []);
  const dismissNotification = useCallback((id: string) => {
    const activeElement = document.activeElement;
    if (activeElement instanceof HTMLElement && activeElement.closest('[data-toast-id]')?.getAttribute('data-toast-id') === id) {
      const previous = returnFocusRef.current;
      if (previous?.isConnected && !previous.matches(':disabled') && previous.getClientRects().length) previous.focus({ preventScroll: true });
      else { const dialog = activeElement.closest<HTMLElement>('dialog, [data-app-dialog]'); if (dialog instanceof HTMLDialogElement) focusDialogSurface(dialog); else if (dialog) dialog.focus({ preventScroll: true }); else document.querySelector<HTMLButtonElement>('button[aria-label="New chat"]')?.focus({ preventScroll: true }); }
    }
    onDismiss(id);
  }, [onDismiss]);
  useEffect(() => {
    if (!toasts.length) return;
    const overflowCount = Math.max(0, toasts.length - TOAST_STACK_LIMIT);
    toasts.slice(0, overflowCount).forEach(toast => dismissNotification(toast.id));
    const timers = toasts.slice(overflowCount).map(toast => {
      const duration = toast.tone === 'error' ? TOAST_ERROR_DURATION : TOAST_DURATION;
      return window.setTimeout(() => dismissNotification(toast.id), Math.max(0, toast.createdAt + duration - Date.now()));
    });
    function dismissOnOutsideClick(event: MouseEvent) {
      const stack = stackRef.current;
      if (!stack || event.detail === 0 || event.composedPath().includes(stack)) return;
      // Toast text lets pointer events pass through, so check the visible cards' bounds.
      const insideToast = [...stack.querySelectorAll('[data-toast-id]')].some(card => {
        const { left, right, top, bottom } = card.getBoundingClientRect();
        return event.clientX >= left && event.clientX <= right && event.clientY >= top && event.clientY <= bottom;
      });
      if (!insideToast) toasts.forEach(({ id }) => onDismiss(id));
    }
    document.addEventListener('click', dismissOnOutsideClick, true);
    return () => {
      timers.forEach(window.clearTimeout);
      document.removeEventListener('click', dismissOnOutsideClick, true);
    };
  }, [toasts, dismissNotification, onDismiss]);
  return createPortal(<div ref={stackRef} data-toast-stack="" onFocusCapture={event => { if (!event.currentTarget.contains(event.relatedTarget) && event.relatedTarget instanceof HTMLElement) returnFocusRef.current = event.relatedTarget; }} {...stylex.props(styles.toasts)}><AnimatePresence initial={false}>{visibleToasts.map((toast, index) => {
    const depth = visibleToasts.length - index - 1;
    return <motion.div key={toast.id} data-toast-id={toast.id} {...stylex.props(styles.toast)} style={{ zIndex: index + 1 }} initial={shouldReduceMotion ? { opacity: 0 } : TOAST_HIDDEN} animate={{ opacity: 1, y: depth * 8, scale: 1 - depth * .04 }} exit={shouldReduceMotion ? { opacity: 0 } : TOAST_HIDDEN} transition={{ type: 'tween', duration: shouldReduceMotion ? .12 : .28, ease: [0.22, 1, 0.36, 1] }}><span aria-hidden="true" {...stylex.props(styles.toastIcon)}>{toast.tone === 'error' ? <CircleAlert size={18} strokeWidth={ICON_STROKE} /> : <Check size={18} strokeWidth={ICON_STROKE} />}</span><span role={toast.tone === 'error' ? 'alert' : 'status'} {...stylex.props(styles.toastMessage)}>{toast.message}</span><motion.button type="button" {...stylex.props(styles.toastClose)} style={{ pointerEvents: depth ? 'none' : 'auto' }} tabIndex={depth ? -1 : 0} whileTap={{ scale: .86 }} aria-label="Dismiss notification" onClick={() => dismissNotification(toast.id)}><X size={16} /></motion.button></motion.div>;
  })}</AnimatePresence></div>, portalTarget);
}

function Drawer({ children, onClose }: { children: React.ReactNode; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const shouldReduceMotion = useReducedMotion();
  useLayoutEffect(() => {
    const dialog = ref.current;
    const active = document.activeElement;
    // The native dialog remembers the focused element when it opens.
    if (active instanceof HTMLTextAreaElement && active.id === 'draft') active.blur();
    const returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (dialog && !dialog.open) { dialog.showModal(); focusDialogSurface(dialog); }
    return () => {
      if (dialog?.open) dialog.close();
      requestAnimationFrame(() => {
        if (document.querySelector(OPEN_DIALOG_SELECTOR)) return;
        const currentFocus = document.activeElement;
        if (currentFocus === document.body || currentFocus === returnFocus) resolveDialogReturnFocus(returnFocus, 'Conversation menu')?.focus({ preventScroll: true });
      });
    };
  }, []);
  useLayoutEffect(() => {
    const dialog = ref.current;
    const viewport = window.visualViewport;
    if (!dialog || !viewport || !matchMedia('(pointer: coarse)').matches) return;
    let layoutWidth = window.innerWidth;
    let expandedHeight = Math.max(window.innerHeight, document.documentElement.clientHeight);
    let frame = 0;
    const fitDrawer = () => {
      const layoutHeight = Math.max(window.innerHeight, document.documentElement.clientHeight);
      expandedHeight = layoutWidth === window.innerWidth ? Math.max(expandedHeight, layoutHeight) : layoutHeight;
      layoutWidth = window.innerWidth;
      const keyboardOnscreen = viewport.scale === 1 && expandedHeight - viewport.height > 150;
      dialog.style.height = keyboardOnscreen ? `${viewport.height}px` : '';
      dialog.style.top = keyboardOnscreen ? `${viewport.offsetTop}px` : '';
      if (keyboardOnscreen) dialog.style.setProperty('--sidebar-actions-display', 'none');
      else dialog.style.removeProperty('--sidebar-actions-display');
    };
    const scheduleFit = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(fitDrawer);
    };
    fitDrawer();
    viewport.addEventListener('resize', scheduleFit);
    viewport.addEventListener('scroll', scheduleFit);
    window.addEventListener('resize', scheduleFit);
    return () => {
      cancelAnimationFrame(frame);
      viewport.removeEventListener('resize', scheduleFit);
      viewport.removeEventListener('scroll', scheduleFit);
      window.removeEventListener('resize', scheduleFit);
    };
  }, []);
  return <dialog ref={ref} tabIndex={-1} data-motion-overlay="" aria-label="Conversation menu" {...stylex.props(styles.drawer)} onKeyDown={trapDialogFocus} onCancel={event => { event.preventDefault(); onClose(); }}>
    <motion.button type="button" tabIndex={-1} data-overlay-backdrop="" aria-label="Close conversation menu" {...stylex.props(styles.drawerBackdrop)} initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: shouldReduceMotion ? .1 : .2 }} onClick={onClose} />
    {/* A full transform can run on the compositor while the sidebar mounts. */}
    <motion.div data-dialog-surface="" {...stylex.props(styles.drawerContent)}
      initial={shouldReduceMotion ? { opacity: 0 } : { transform: DRAWER_OFFSCREEN }}
      animate={shouldReduceMotion ? { opacity: 1 } : { transform: DRAWER_ONSCREEN }}
      transition={{ type: 'tween', duration: shouldReduceMotion ? DRAWER_FADE_SECONDS : DRAWER_SLIDE_SECONDS, ease: [0.22, 1, 0.36, 1] }}>{children}</motion.div>
  </dialog>;
}

const styles = stylex.create({
  sidechatQuote: { margin: '0 0 14px', borderLeftWidth: 2, borderLeftStyle: 'solid', borderLeftColor: tokens.border, padding: '4px 12px', maxHeight: '25svh', overflowY: 'auto', color: tokens.muted, fontSize: '.875rem', lineHeight: 1.5, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' },
  sidechatLabel: { display: 'flex', flexDirection: 'column', gap: 8, fontSize: '.875rem' },
  app: { display: 'flex', width: '100%', height: '100dvh', overflow: 'hidden', position: 'fixed', top: 0, left: 0, color: tokens.text, backgroundColor: tokens.canvas },
  desktopSidebar: { width: 288, flexShrink: 0, height: '100%', borderRightWidth: 1, borderRightStyle: 'solid', borderRightColor: tokens.border, '@media (max-width: 820px)': { display: 'none' } },
  panelLoading: { padding: '16px 20px', color: tokens.muted, fontSize: '.875rem' },
  main: { display: 'flex', flexDirection: 'column', position: 'relative', height: '100%', minHeight: 0, minWidth: 0, flex: 1 },
  header: { flexShrink: 0, width: '100%', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, minHeight: 68, padding: 'calc(12px + env(safe-area-inset-top)) max(18px, env(safe-area-inset-right)) 12px max(18px, env(safe-area-inset-left))', backgroundColor: tokens.canvas },
  headerLeft: { display: 'flex', alignItems: 'center', gap: 12, minWidth: 0, flex: 1 },
  heading: { display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 },
  headerActions: { display: 'flex', alignItems: 'center', gap: 0, padding: 0, borderRadius: 28, flexShrink: 0, pointerEvents: 'auto' },
  mobileMenu: { display: 'none', borderRadius: '50%', pointerEvents: 'auto', '@media (max-width: 820px)': { display: 'inline-flex' } },
  title: { fontSize: '.9375rem', lineHeight: 1.25, fontWeight: 650, letterSpacing: '-.2px', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
  subtitle: { color: tokens.muted, fontSize: '.75rem', lineHeight: 1.25, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
  scrollRegion: { position: 'relative', flex: 1, minHeight: 0, minWidth: 0 },
  scrollBehindDock: { marginBottom: 'calc(0px - var(--chat-dock-height, 0px))' },
  dock: { display: 'flex', flexDirection: 'column', flexShrink: 0 },
  floatingDock: { position: 'relative', zIndex: 2, pointerEvents: 'none' },
  handoffCard: { width: 'calc(100% - 32px)', maxWidth: 460, boxSizing: 'border-box', padding: '10px 12px', margin: '4px auto', borderWidth: 1, borderStyle: 'solid', borderColor: tokens.border, borderRadius: 16, backgroundColor: tokens.surface, color: tokens.text, pointerEvents: 'auto' },
  handoffHeading: { display: 'flex', alignItems: 'center', gap: 8, fontSize: '.875rem', overflowWrap: 'anywhere' },
  handoffCopy: { margin: '4px 0', fontSize: '.8125rem', lineHeight: 1.45, color: tokens.muted, overflowWrap: 'anywhere' },
  handoffActions: { display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 },
  empty: { display: 'flex', height: '100%', flex: 1, alignItems: 'center', justifyContent: 'center', textAlign: 'center' },
  emptyTitle: { fontSize: '1.6875rem', lineHeight: 1.3, letterSpacing: '-.7px', fontWeight: 600, margin: 0, '@media (max-width: 375px)': { fontSize: '1.5rem' } },
  conversationLoading: { display: 'flex', height: '100%', alignItems: 'flex-end', padding: '20px max(20px, env(safe-area-inset-right)) 20px max(20px, env(safe-area-inset-left))', minWidth: 0 },
  messageSkeleton: { display: 'flex', flexDirection: 'column', gap: 12, width: '100%', maxWidth: 736, margin: '0 auto' },
  skeletonLine: { height: 12, borderRadius: 6, backgroundColor: tokens.bubble },
  notice: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, margin: '0 16px', padding: '10px 14px', borderRadius: 14, backgroundColor: tokens.surface, fontSize: '0.8125rem', lineHeight: 1.5, flexShrink: 0 },
  noticeAction: { backgroundColor: 'transparent', color: tokens.text, borderWidth: 0, minHeight: 32, fontSize: '0.8125rem', textDecoration: 'underline' },
  drawer: { display: 'block', position: 'fixed', inset: 0, padding: 0, margin: 0, borderWidth: 0, backgroundColor: 'transparent', width: '100%', height: '100dvh', maxWidth: '100%', maxHeight: 'none', overflow: 'hidden' },
  drawerBackdrop: { position: 'absolute', inset: 0, width: '100%', height: '100%', padding: 0, borderWidth: 0, backgroundColor: 'rgb(0 0 0 / .28)' },
  drawerContent: { position: 'relative', zIndex: 1, width: 'min(320px, 87vw)', height: '100%', boxShadow: '8px 0 32px rgb(0 0 0 / .08)' },
  deleteTitle: { fontSize: '1rem', fontWeight: 550, lineHeight: 1.5, overflowWrap: 'anywhere' },
  toasts: { position: 'fixed', top: 'calc(env(safe-area-inset-top) + 72px)', right: 16, left: 16, bottom: 'auto', margin: 0, width: 'auto', height: 'auto', borderWidth: 0, padding: 0, overflow: 'visible', backgroundColor: 'transparent', display: 'grid', justifyItems: 'center', zIndex: 10, pointerEvents: 'none' },
  toast: { gridArea: '1 / 1', transformOrigin: 'top center', display: 'flex', alignItems: 'center', gap: 10, padding: '10px 12px 10px 16px', minHeight: 48, width: '100%', maxWidth: 440, boxSizing: 'border-box', backgroundColor: tokens.text, color: tokens.canvas, borderRadius: 18, boxShadow: '0 4px 20px rgb(0 0 0 / .14)', pointerEvents: 'none' },
  toastMessage: { flex: 1, fontSize: '0.8125rem', lineHeight: 1.45, overflowWrap: 'anywhere', minWidth: 0, display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 3, overflow: 'hidden' },
  toastIcon: { display: 'flex', flexShrink: 0 },
  toastClose: { backgroundColor: 'transparent', color: 'inherit', borderWidth: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', width: 36, height: 36, flexShrink: 0, pointerEvents: 'auto' },
});
