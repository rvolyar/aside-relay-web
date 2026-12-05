import { Children, createContext, forwardRef, memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { HTMLAttributes, ReactNode, RefObject } from 'react';
import { Virtuoso } from 'react-virtuoso';
import type { ListProps, VirtuosoHandle } from 'react-virtuoso';
import * as stylex from '@stylexjs/stylex';
import ReactMarkdown from 'react-markdown';
import type { Components, Options as MarkdownOptions } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { DiffView } from './LazyDiffView';
import { looksLikeDiff } from './diff';
import { ArrowDown, Copy, Check, Code2, FileText } from 'lucide-react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import type { ChatMessage, CitationSource, UseChat } from './types';
import { tokens } from './tokens.stylex';
import { CITATION_TITLE_PREFIX, formatCitations } from './citations';
import { ICON_STROKE, IconButton, styles as ui } from './ui';
import { VISUAL_MESSAGE_PREFIX, visualDocument, visualTheme } from './visual';
import { Activity } from './Activity';
import { useMessageMenu } from './useMessageMenu';
import { QueuedBubble } from './QueuedMessages';
import { FileDownload, MediaPlayer, type MediaFormat } from './MediaPlayer';
import { PdfPreview } from './PdfPreview';
import { isIOSHomeScreenApp } from './relayNavigation';
import { Button } from './Button';
import { Dialog, DialogActions, DialogDescription } from './Dialog';
import { DraftCard } from './DraftCard';
import { DRAFT_LANGUAGES, parseDraft } from './drafts';

const markdownPlugins = [remarkGfm];
type HighlightPlugins = NonNullable<MarkdownOptions['rehypePlugins']>;
let highlightPlugins: HighlightPlugins | undefined;
let highlightPromise: Promise<HighlightPlugins> | undefined;
const languageFence = /^[^`~\r\n]*(?:`{3,}|~{3,})[ \t]*[^\s`~]/m;
const attachmentPrompt = /^\[(?:Attached files|첨부 (?:이미지|파일))\]\n((?:- .*\n)+)(?:Inspect the attached files with the appropriate tools before replying\.|위 (?:이미지|파일)[을를][^\n]*)(?:\n\n?)?/;
const initialLocation = { index: 'LAST', align: 'end' } as const;
const HISTORY_PREFETCH_VIEWPORTS = 2;
const MESSAGE_VIEWPORT_BUFFER = { top: 640, bottom: 320 };
const MESSAGE_ROW_BUFFER = { top: 3, bottom: 2 };
const HISTORY_SCROLL_IDLE_MS = 130;
type HistoryAnchor = { seq: string; offset: number };
const PREVIEW_HEIGHT = 'clamp(240px, 62svh, 560px)';
type HistoryControls = Pick<UseChat, 'olderMessageState' | 'loadOlderMessages'>;
type MessageListContext = HistoryControls & { firstItemIndex: number; stabilizeScroll: boolean; showJump: boolean; jumpToLatest: () => void };
type HistoryGroup = { kind: 'message'; message: ChatMessage } | { kind: 'activity'; messages: ChatMessage[] };
type MessageGroup = HistoryGroup | { kind: 'pending' | 'live' | 'working' | 'paused' } | { kind: 'queue'; index: number };

const ChatList = forwardRef<HTMLDivElement, ListProps & { context?: MessageListContext }>(function ChatList({ context, ...props }, ref) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const previousRange = useRef<{ first: number; last: number; base: number } | undefined>(undefined);
  const unmeasured = useRef(new Set<number>());
  const setList = useCallback((element: HTMLDivElement | null) => {
    listRef.current = element;
    if (typeof ref === 'function') return ref(element);
    if (ref) ref.current = element;
  }, [ref]);

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const first = Number(list.firstElementChild?.getAttribute('data-item-index'));
    const last = Number(list.lastElementChild?.getAttribute('data-item-index'));
    const previous = previousRange.current;
    const base = context?.firstItemIndex;
    const isOverlapping = previous && first <= previous.last && last >= previous.first;
    if (!context?.stabilizeScroll || base === undefined || !Number.isFinite(first) || !Number.isFinite(last)
        || !isOverlapping || previous.base !== base) {
      unmeasured.current.clear();
      previousRange.current = base === undefined || !Number.isFinite(first) || !Number.isFinite(last) ? undefined : { first, last, base };
      list.style.translate = '';
      return;
    }
    previousRange.current = { first, last, base };
    if (first >= previous.first && !unmeasured.current.size) return;

    // A newly mounted row above the viewport can be taller than its estimate.
    // Offset the list until Virtuoso publishes the measured height, without changing scrollTop during a flick.
    let outstandingHeight = 0;
    const pending = new Set<number>();
    for (const child of list.children) {
      if (!(child instanceof HTMLElement)) continue;
      const index = Number(child.dataset.itemIndex);
      if (index >= previous.first && !unmeasured.current.has(index)) continue;
      const knownHeight = Number(child.dataset.knownSize);
      if (!Number.isFinite(index) || !Number.isFinite(knownHeight) || knownHeight <= 0) continue;
      const delta = child.offsetHeight - knownHeight;
      if (Math.abs(delta) <= 1) continue;
      pending.add(index);
      outstandingHeight += delta;
    }
    unmeasured.current = pending;
    list.style.translate = Math.abs(outstandingHeight) > 1 ? `0 ${-outstandingHeight}px` : '';
  });

  return <div {...props} ref={setList} />;
});

const messageListComponents = {
  List: ChatList,
  Header: function ChatHistoryHeader({ context }: { context: HistoryControls }) {
    return <div {...stylex.props(styles.conversationStart)}><OlderMessages controls={context} /></div>;
  },
  Footer: function ChatDockSpace() {
    return <div aria-hidden="true" {...stylex.props(styles.dockSpace)} />;
  },
  Scroller: forwardRef<HTMLDivElement, HTMLAttributes<HTMLDivElement> & { context?: MessageListContext }>(function ChatScroller({ style, context, children, ...props }, ref) {
    return <div {...props} ref={ref} id="chatScroll" role="region" aria-label="Conversation" tabIndex={0} style={style} {...stylex.props(styles.scroller)}>
      <div {...stylex.props(styles.jumpAnchor)}>
        <AnimatePresence>{context?.showJump && <motion.button key="jump" type="button" aria-label="Scroll to latest message" {...stylex.props(styles.jump, ui.glass)}
          initial={{ opacity: 0, scale: .86, y: 8 }} animate={{ opacity: 1, scale: 1, y: 0 }} exit={{ opacity: 0, scale: .9, y: 6 }}
          transition={{ duration: .16 }} whileTap={{ scale: .9 }} onMouseDown={event => {
            // Blurring the draft collapses the composer and moves the arrow before click lands.
            if (event.button === 0 && document.activeElement?.id === 'draft') event.preventDefault();
          }} onClick={context.jumpToLatest}><ArrowDown size={19} strokeWidth={ICON_STROKE} /></motion.button>}</AnimatePresence>
      </div>
      {children}
    </div>;
  }),
};

function OlderMessages({ controls }: { controls: HistoryControls }) {
  const { olderMessageState, loadOlderMessages } = controls;
  if (!olderMessageState) return null;
  return <Button size="compact" disabled={olderMessageState === 'loading'} aria-busy={olderMessageState === 'loading'} onClick={() => void loadOlderMessages()}>
    {olderMessageState === 'loading' ? 'Loading older messages…' : olderMessageState === 'error' ? 'Retry loading older messages' : 'Load older messages'}
  </Button>;
}

function estimateHistoryHeights(groups: MessageGroup[]) {
  const viewport = document.querySelector<HTMLElement>('main[aria-label="Chat"]');
  const rootStyle = getComputedStyle(document.documentElement);
  const fontSize = Number.parseFloat(rootStyle.fontSize) || 16;
  const contentWidth = Math.min(736, viewport?.clientWidth || innerWidth) - 40;
  const measure = document.createElement('canvas').getContext('2d');
  if (measure) measure.font = `${fontSize}px ${rootStyle.getPropertyValue('--font-content').trim() || 'sans-serif'}`;
  const textWidth = (text: string) => measure?.measureText(text).width ?? text.length * fontSize * .48;

  return groups.map(group => {
    if (group.kind === 'activity') return 29;
    if (group.kind !== 'message') return 96;
    const { message } = group;
    const isUser = message.role === 'user';
    const lineWidth = Math.max(80, isUser ? contentWidth * .88 - 36 : contentWidth);
    const lineHeight = fontSize * (isUser ? 1.55 : 1.6);
    const imageHeight = Math.max(160, Math.min(320, innerWidth * .52));
    const text = messageText(message);
    const lines = text.split('\n');
    let height = isUser ? 38 : 14;
    let inCode = false;
    for (const line of lines) {
      if (!isUser && /^\s*(?:```|~~~)/.test(line)) {
        if (!inCode) height += 60;
        inCode = !inCode;
      } else if (inCode) {
        height += fontSize * 1.2;
      } else if (!line.trim()) {
        height += isUser ? lineHeight : 12;
      } else if (!isUser && /^\s*\|.*\|\s*$/.test(line)) {
        const cells = line.trim().slice(1, -1).split(/(?<!\\)\|/);
        if (cells.every(cell => /^\s*:?-+:?\s*$/.test(cell))) {
          height += 36; // The separator has no table row, but the table has vertical margins.
          continue;
        }
        const widths = cells.map(cell => textWidth(cell.trim().replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')) * .875);
        const totalWidth = widths.reduce((sum, width) => sum + width, 0);
        const extraWidth = Math.max(0, lineWidth - cells.length * 120);
        const rowLines = Math.max(1, ...widths.map(width =>
          Math.ceil(width / (92 + (totalWidth ? extraWidth * width / totalWidth : 0)))));
        height += 23 + rowLines * lineHeight * .875;
      } else {
        height += Math.max(1, Math.ceil(textWidth(line) / Math.max(70, lineWidth - fontSize))) * lineHeight;
      }
    }
    height += message.blocks.filter(block => block.type === 'image').length * imageHeight;
    return Math.round(height);
  });
}

export function messageText(message: ChatMessage) {
  return message.blocks.filter(block => block.type === 'text').map(block => block.text).join('\n');
}

function prepareHistory(messages: ChatMessage[]) {
  const sources = new Map<string, CitationSource>();
  const messageById = new Map<string, ChatMessage>();
  const results = new Map<string, ChatMessage>();
  const callIds = new Set<string>();
  const groups: HistoryGroup[] = [];
  let lastConversationSeq: number | undefined;

  for (const message of messages) {
    messageById.set(String(message.seq), message);
    if (message.role === 'user' || message.role === 'assistant') lastConversationSeq = message.seq;
    if (message.role === 'toolResult' && message.toolCallId) results.set(message.toolCallId, message);
    for (const source of message.sources ?? []) sources.set(source.id, source);
    for (const block of message.blocks) if (block.type === 'toolCall' && block.id) callIds.add(block.id);
  }
  for (const message of messages) {
    if (message.role === 'user') { groups.push({ kind: 'message', message }); continue; }
    if (message.role === 'toolResult' && message.toolCallId && callIds.has(message.toolCallId)) continue;
    const textBlocks = message.blocks.filter(block => block.type === 'text' || block.type === 'image');
    const activities = message.role === 'toolResult' || message.role === 'system' ? message.blocks : message.blocks.filter(block => block.type !== 'text' && block.type !== 'image');
    if (activities.length) {
      const previous = groups.at(-1);
      const activity = { ...message, blocks: activities };
      if (previous?.kind === 'activity') previous.messages.push(activity);
      else groups.push({ kind: 'activity', messages: [activity] });
    }
    if (textBlocks.length && message.role !== 'toolResult' && message.role !== 'system') {
      groups.push({ kind: 'message', message: { ...message, blocks: textBlocks } });
    }
  }
  return { groups, lastConversationSeq, messageById, results, sources: [...sources.values()] };
}

function textContent(node: ReactNode): string {
  return Children.toArray(node).map(child => {
    if (typeof child === 'string' || typeof child === 'number') return String(child);
    if (typeof child === 'object' && 'props' in child) return textContent((child.props as { children?: ReactNode }).children);
    return '';
  }).join('');
}

function CopyButton({ text, notify }: { text: string; notify: (text: string, kind?: 'success' | 'error') => void }) {
  const [isCopied, setCopied] = useState(false);
  useEffect(() => { if (!isCopied) return; const timer = setTimeout(() => setCopied(false), 1800); return () => clearTimeout(timer); }, [isCopied]);
  return <IconButton label={isCopied ? 'Copied' : 'Copy'} onClick={async () => {
    try { await navigator.clipboard.writeText(text); setCopied(true); notify('Copied to clipboard', 'success'); }
    catch { notify('Could not copy. Select the text to copy it.', 'error'); }
  }}>{isCopied ? <Check size={18} strokeWidth={ICON_STROKE} /> : <Copy size={18} strokeWidth={ICON_STROKE} />}</IconButton>;
}

function CodeBlock({ children, notify, isIncomplete, onAction }: { children: ReactNode; notify: (text: string, kind?: 'success' | 'error') => void; isIncomplete: boolean; onAction?: (text: string) => void }) {
  const code = textContent(children);
  const child = Children.toArray(children)[0];
  const language = typeof child === 'object' && 'props' in child ? (child.props as { className?: string }).className?.match(/language-(\S+)/)?.[1] : undefined;
  if (language === 'mermaid') return <Diagram source={code} notify={notify} />;
  if (language === 'diff' || language === 'patch' || language === 'udiff') return <DiffView source={code} assumeDiff isStreaming={isIncomplete} notify={notify} />;
  if ((!language || language === 'text' || language === 'plaintext' || language === 'console' || language === 'bash' || language === 'shell') && looksLikeDiff(code)) return <DiffView source={code} isStreaming={isIncomplete} notify={notify} />;
  if (language && DRAFT_LANGUAGES.has(language)) {
    if (isIncomplete) return <div {...stylex.props(styles.code)}><div {...stylex.props(styles.codeHeader)}><span>Writing draft…</span></div></div>;
    const data = parseDraft(code);
    if (data) return <DraftCard key={`${language}:${Boolean(onAction)}:${code}`} language={language} data={data} source={code} notify={notify} onAction={onAction} />;
  }
  if (language === 'visual' || language === 'html') return isIncomplete ? <div {...stylex.props(styles.code)}><div {...stylex.props(styles.codeHeader)}><span>Building visual…</span><CopyButton text={code} notify={notify} /></div><div role="status" {...stylex.props(styles.visual)} /></div> : <Visual source={code} notify={notify} />;
  return <div {...stylex.props(styles.code)}><div {...stylex.props(styles.codeHeader)}><span>{language || 'Text'}</span><CopyButton text={code} notify={notify} /></div><pre role="region" aria-label={(language || 'Text') + ' code'} tabIndex={0}>{children}</pre></div>;
}

function Visual({ source, notify }: { source: string; notify: (text: string, kind?: 'success' | 'error') => void }) {
  const id = useId();
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [isSource, setSource] = useState(false);
  const srcDoc = useMemo(() => visualDocument(source, id), [source, id]);
  useEffect(() => {
    const sendTheme = () => frameRef.current?.contentWindow?.postMessage({ type: VISUAL_MESSAGE_PREFIX + 'theme', id, ...visualTheme() }, '*');
    const receive = (event: MessageEvent<unknown>) => {
      if (event.source !== frameRef.current?.contentWindow || typeof event.data !== 'object' || event.data === null) return;
      const data = event.data;
      if (Reflect.get(data, 'id') !== id) return;
      const type = Reflect.get(data, 'type');
      if (type === VISUAL_MESSAGE_PREFIX + 'ready') sendTheme();
    };
    window.addEventListener('message', receive);
    const observer = new MutationObserver(sendTheme);
    observer.observe(window.document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'style'] });
    sendTheme();
    return () => { window.removeEventListener('message', receive); observer.disconnect(); };
  }, [id]);
  return <div {...stylex.props(styles.code)}><div {...stylex.props(styles.codeHeader)}><Button size="compact" aria-label={isSource ? 'Show visual preview' : 'Show visual source'} onClick={() => setSource(!isSource)}><Code2 size={16} aria-hidden="true" />{isSource ? 'Preview' : 'Source'}</Button><CopyButton text={source} notify={notify} /></div>
    <div hidden={isSource}><iframe ref={frameRef} title="HTML visual" sandbox="allow-scripts" referrerPolicy="no-referrer" srcDoc={srcDoc} {...stylex.props(styles.visual)} /></div>
    {isSource && <pre role="region" aria-label="Visual source" tabIndex={0} {...stylex.props(styles.previewSource)}>{source}</pre>}
  </div>;
}

type Mermaid = { initialize: (options: Record<string, unknown>) => void; render: (id: string, source: string) => Promise<{ svg: string }> };
let mermaidPromise: Promise<Mermaid> | undefined;
function loadMermaid() {
  if (!mermaidPromise) mermaidPromise = new Promise<Mermaid>((resolve, reject) => {
    const script = document.createElement('script'); script.src = '/vendor/mermaid.min.js';
    script.onload = () => { const mermaid = (window as Window & { mermaid?: Mermaid }).mermaid; if (mermaid) { mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: 'neutral', fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--font-content').trim() }); resolve(mermaid); } else reject(new Error('Diagram unavailable')); };
    script.onerror = () => { script.remove(); mermaidPromise = undefined; reject(new Error('Diagram unavailable')); }; document.head.appendChild(script);
  });
  return mermaidPromise;
}
function Diagram({ source, notify }: { source: string; notify: (text: string, kind?: 'success' | 'error') => void }) {
  const id = useId().replace(/[^a-zA-Z0-9]/g, '');
  const [svg, setSvg] = useState(''); const [hasError, setError] = useState(false); const [isSource, setSource] = useState(false);
  useEffect(() => { let isActive = true; setError(false); setSvg('');
    void loadMermaid().then(async mermaid => { await document.fonts.ready; const result = await mermaid.render('diagram' + id, source); if (isActive) setSvg(result.svg); }).catch(() => { if (isActive) setError(true); });
    return () => { isActive = false; };
  }, [source, id]);
  return <div {...stylex.props(styles.code)}><div {...stylex.props(styles.codeHeader)}><Button size="compact" onClick={() => setSource(!isSource)}><Code2 size={16} />{isSource ? 'Diagram' : 'Source'}</Button><CopyButton text={source} notify={notify} /></div>
    {isSource || hasError ? <pre role="region" aria-label="Diagram source" tabIndex={0} {...stylex.props(styles.previewSource)}>{source}</pre> : svg ? <div role="region" aria-label="Diagram" tabIndex={0} {...stylex.props(styles.diagram)} dangerouslySetInnerHTML={{ __html: svg }} /> : <p role="status" {...stylex.props(ui.muted, styles.diagram)}>Loading diagram…</p>}
  </div>;
}

export function Messages({ chat, listRef, onAtBottomChange, notify, onZoom, onOpenSession, onComposeContext, onAskSidechat, agentIds, stabilizeScroll, showJump }: {
  chat: UseChat; listRef: RefObject<VirtuosoHandle | null>; onAtBottomChange: (isAtBottom: boolean) => void; notify: (text: string, kind?: 'success' | 'error') => void; onZoom: (src: string) => void;
  onOpenSession: (sessionId: string) => void;
  onComposeContext: (context: { messageId: string; text: string }) => void;
  onAskSidechat?: (context: { messageId: string; text: string }) => void;
  agentIds?: string[];
  stabilizeScroll: boolean;
  showJump: boolean;
}) {
  const { messages, pendingPrompt, liveAssistant, isRunning } = chat;
  const [isNavigatingTurns, setNavigatingTurns] = useState(false);
  const [initialMessageSeq, setInitialMessageSeq] = useState(messages[0]?.seq);
  if (initialMessageSeq === undefined && messages[0]) setInitialMessageSeq(messages[0].seq);
  const shouldReduceMotion = useReducedMotion();
  const { groups: history, lastConversationSeq, messageById, results, sources } = useMemo(() => prepareHistory(messages), [messages]);
  const sendDraftAction = useCallback((prompt: string) => { void chat.send(prompt); }, [chat.send]);
  const onDraftAction = !isRunning && pendingPrompt === undefined && !chat.queuedMessages.length ? sendDraftAction : undefined;
  const { handlers, menu, selectableId } = useMessageMenu({ textForMessage: id => {
    if (liveAssistant?.streamId === id) return formatCitations({ text: liveAssistant.text, sources, isStreaming: !liveAssistant.done });
    const message = messageById.get(id);
    if (!message) return '';
    return message.role === 'user' ? messageText(message).replace(attachmentPrompt, '') : formatCitations({ text: messageText(message), sources });
  }, notify, sessionId: chat.sessionId, request: chat.request, onOpenSession,
    onRefreshMessages: async () => { await chat.refreshMessages(); }, onComposeContext, onAskSidechat,
    onNavigateTurns: () => setNavigatingTurns(true) });
  const [editingId, setEditingId] = useState<string>();
  const [editText, setEditText] = useState('');
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  function changeExpanded(id: string, isOpen: boolean) { setExpanded(current => current[id] === isOpen ? current : { ...current, [id]: isOpen }); }
  const hasEditor = chat.queuedMessages.some(message => message.id === editingId);
  const queueCountRef = useRef(chat.queuedMessages.length);
  const isFollowingRef = useRef(true);
  const scrollFrameRef = useRef(0);
  const historyAnchorRef = useRef<HistoryAnchor>(null);
  const lastHistoryScrollRef = useRef(0);
  const historyPrefetchArmedRef = useRef(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const startReadingHistory = useCallback(() => {
    isFollowingRef.current = false;
    historyAnchorRef.current = null;
    historyPrefetchArmedRef.current = true;
  }, []);

  useEffect(() => {
    if (!stabilizeScroll) return;
    const coarsePointer = matchMedia('(pointer: coarse)');
    function forwardDraftWheel(event: WheelEvent) {
      const draft = event.target;
      if (event.defaultPrevented || event.ctrlKey || !(draft instanceof HTMLTextAreaElement)
          || !coarsePointer.matches || draft.id !== 'draft' || document.activeElement !== draft
          || draft.scrollHeight > draft.clientHeight + 1) return;
      const { deltaMode, deltaX, deltaY } = event;
      if (!deltaY || Math.abs(deltaX) >= Math.abs(deltaY)) return;
      const scroller = containerRef.current?.querySelector<HTMLElement>('#chatScroll');
      if (!scroller) return;
      const bottom = scroller.scrollHeight - scroller.clientHeight;
      if (bottom <= 1 || (deltaY > 0 && scroller.scrollTop >= bottom - 1)) return;
      // iPhone Mirroring sends wheel input to the focused textarea even when the cursor is over the chat.
      event.preventDefault();
      const scrollUnit = deltaMode === WheelEvent.DOM_DELTA_PAGE ? scroller.clientHeight
        : deltaMode === WheelEvent.DOM_DELTA_LINE ? Number.parseFloat(getComputedStyle(draft).lineHeight) || 16 : 1;
      startReadingHistory();
      scroller.scrollBy({ top: deltaY * scrollUnit, behavior: 'instant' });
    }
    document.addEventListener('wheel', forwardDraftWheel, { passive: false });
    return () => document.removeEventListener('wheel', forwardDraftWheel);
  }, [stabilizeScroll, startReadingHistory]);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const observer = new ResizeObserver(followLatest);
    observer.observe(container);
    return () => { observer.disconnect(); cancelAnimationFrame(scrollFrameRef.current); };
  }, [listRef]);
  useLayoutEffect(() => {
    if (pendingPrompt !== undefined || chat.queuedMessages.length > queueCountRef.current) { isFollowingRef.current = true; listRef.current?.scrollToIndex(initialLocation); }
    queueCountRef.current = chat.queuedMessages.length;
  }, [pendingPrompt, chat.queuedMessages.length, listRef]);
  const hasPendingPrompt = pendingPrompt !== undefined;
  const hasLiveAssistant = Boolean(liveAssistant?.text);
  const queuedCount = chat.queuedMessages.length;
  const { isQueuePaused } = chat;
  const groups = useMemo(() => {
    const rows: MessageGroup[] = [...history];
    if (hasPendingPrompt) rows.push({ kind: 'pending' });
    if (hasLiveAssistant) rows.push({ kind: 'live' });
    else if (isRunning) rows.push({ kind: 'working' });
    for (let index = 0; index < queuedCount; index++) rows.push({ kind: 'queue', index });
    if (isQueuePaused) rows.push({ kind: 'paused' });
    return rows;
  }, [history, hasPendingPrompt, hasLiveAssistant, isRunning, queuedCount, isQueuePaused]);
  const [heightEstimates] = useState(() => stabilizeScroll ? estimateHistoryHeights(groups) : []);
  const initialSeq = initialMessageSeq ?? 0;
  const prependedGroups = useMemo(() => history.filter(group => {
    const lastSeq = group.kind === 'message' ? group.message.seq : group.messages.at(-1)?.seq;
    return lastSeq !== undefined && lastSeq < initialSeq;
  }).length, [history, initialSeq]);
  // One log entry can produce both an activity group and a message row.
  const firstItemIndex = 2 * initialSeq + 1 - prependedGroups;
  const historyControls: MessageListContext = { olderMessageState: chat.olderMessageState, loadOlderMessages: loadOlderHistory, firstItemIndex, stabilizeScroll, showJump, jumpToLatest };

  useLayoutEffect(() => {
    const anchor = historyAnchorRef.current;
    const scroller = containerRef.current?.querySelector<HTMLElement>('#chatScroll');
    if (!anchor || !scroller) return;
    const { seq, offset } = anchor;
    const index = groups.findIndex(group => group.kind === 'message' && String(group.message.seq) === seq);
    if (index < 0) { historyAnchorRef.current = null; return; }
    let frame = 0;
    let frames = 0;
    let stableFrames = 0;
    // Virtuoso first estimates the height of the prepended rows, then measures them.
    function restore() {
      if (historyAnchorRef.current !== anchor || !scroller) return;
      frames += 1;
      const row = scroller.querySelector<HTMLElement>(`[data-message-id="${seq}"]`);
      if (!row && frames === 3) listRef.current?.scrollToIndex({ index, align: 'start', offset: -offset });
      if (row) {
        const shift = row.getBoundingClientRect().top - scroller.getBoundingClientRect().top - offset;
        stableFrames = Math.abs(shift) <= 1 ? stableFrames + 1 : 0;
        if (!stableFrames && frames >= 3) scroller.scrollBy({ top: shift, behavior: 'instant' });
      }
      if (frames < 12 && stableFrames < 3) frame = requestAnimationFrame(restore);
      else historyAnchorRef.current = null;
    }
    frame = requestAnimationFrame(restore);
    return () => cancelAnimationFrame(frame);
  // The anchor belongs to the message update that prepends a page.
  }, [messages, listRef]);

  function loadOlderHistory() {
    isFollowingRef.current = false;
    historyPrefetchArmedRef.current = false;
    return chat.loadOlderMessages(waitForHistoryViewport);
  }

  function waitForHistoryViewport(signal: AbortSignal) {
    return new Promise<void>(resolve => {
      let timer: number | undefined;
      function finish() {
        window.clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        resolve();
      }
      function checkViewport() {
        const scroller = containerRef.current?.querySelector<HTMLElement>('#chatScroll');
        if (signal.aborted || !scroller) { finish(); return; }
        // Keep changing the list's leading offset out of an active flick.
        // At the top edge there is no more upward motion to interrupt.
        const remaining = HISTORY_SCROLL_IDLE_MS - (performance.now() - lastHistoryScrollRef.current);
        if (scroller.scrollTop > 1 && remaining > 0) {
          timer = window.setTimeout(checkViewport, Math.ceil(remaining));
          return;
        }
        const { top, height } = scroller.getBoundingClientRect();
        const line = top + height * 0.5;
        const row = [...scroller.querySelectorAll<HTMLElement>('article[data-message-id]')].find(item => {
          const bounds = item.getBoundingClientRect();
          return bounds.bottom > line && bounds.top < top + height;
        });
        if (!isFollowingRef.current && row?.dataset.messageId && /^\d+$/.test(row.dataset.messageId)) {
          historyAnchorRef.current = { seq: row.dataset.messageId, offset: row.getBoundingClientRect().top - top };
        }
        finish();
      }
      signal.addEventListener('abort', finish, { once: true });
      checkViewport();
    });
  }

  function prefetchOlderHistory() {
    if (historyPrefetchArmedRef.current && !isFollowingRef.current && chat.olderMessageState === 'ready') void loadOlderHistory();
  }

  function jumpToLatest() {
    historyAnchorRef.current = null;
    historyPrefetchArmedRef.current = false;
    isFollowingRef.current = true;
    listRef.current?.scrollToIndex(initialLocation);
  }

  return <div ref={containerRef} id="messages" {...stylex.props(styles.messages)} {...handlers}
    onClickCapture={event => { if (event.target instanceof Element && event.target.closest('summary')) startReadingHistory(); }}
    onPointerDownCapture={event => { if (event.target instanceof Element && event.target.id === 'chatScroll') startReadingHistory(); }}
    onWheelCapture={startReadingHistory} onTouchMoveCapture={startReadingHistory}
    onKeyDownCapture={event => {
      if (['ArrowUp', 'PageUp', 'Home'].includes(event.key)) startReadingHistory();
      else if (['ArrowDown', 'PageDown', 'End'].includes(event.key)) historyAnchorRef.current = null;
      if (event.key === 'Home' && event.target instanceof HTMLElement && event.target.id === 'chatScroll') {
        event.preventDefault();
        if (event.target.scrollTop === 0) prefetchOlderHistory();
        else event.target.scrollTo({ top: 0, behavior: 'instant' });
      }
    }}>
    <Virtuoso ref={listRef} data={groups} components={messageListComponents} context={historyControls}
      firstItemIndex={firstItemIndex} startReached={prefetchOlderHistory}
      onScroll={event => {
        lastHistoryScrollRef.current = performance.now();
        const { scrollTop, clientHeight } = event.currentTarget;
        if (scrollTop > 1 && scrollTop < clientHeight * HISTORY_PREFETCH_VIEWPORTS) prefetchOlderHistory();
      }}
      initialTopMostItemIndex={initialLocation} initialItemCount={8} heightEstimates={heightEstimates.length ? heightEstimates : undefined} defaultItemHeight={heightEstimates.length ? undefined : 96}
      increaseViewportBy={MESSAGE_VIEWPORT_BUFFER} minOverscanItemCount={MESSAGE_ROW_BUFFER}
      atBottomThreshold={2} atBottomStateChange={isAtBottom => {
        if (isAtBottom) { isFollowingRef.current = true; historyAnchorRef.current = null; }
        onAtBottomChange(isAtBottom);
      }} followOutput={false} totalListHeightChanged={followLatest} style={{ height: '100%' }}
      computeItemKey={(_, group) => group.kind === 'message' ? group.message.responseId ?? 'message-' + group.message.seq : group.kind === 'activity' ? 'activity-' + group.messages[0].seq : group.kind === 'queue' ? chat.queuedMessages[group.index].id : group.kind === 'live' ? liveAssistant?.responseId ?? liveAssistant?.streamId ?? 'live' : group.kind}
      itemContent={(index, group) => <div {...stylex.props(styles.row, group.kind === 'activity' && styles.activityRow)}>{renderGroup(group, index - firstItemIndex)}</div>} />
    {menu}
    {isNavigatingTurns && <Dialog title="Jump to turn" onClose={() => setNavigatingTurns(false)} disablePointerDismissal>
      <div {...stylex.props(styles.turnList)}><OlderMessages controls={historyControls} />
        {groups.flatMap((group, index) => group.kind === 'message' && group.message.role === 'user' ? [<button key={group.message.seq} type="button" {...stylex.props(styles.turnButton)} onClick={() => {
          startReadingHistory();
          setNavigatingTurns(false);
          requestAnimationFrame(() => {
            listRef.current?.scrollToIndex({ index, align: 'start', offset: -8 });
          });
        }}>{messageText(group.message).replace(attachmentPrompt, '') || 'Attachment'}</button>] : [])}
      </div>
      {!messages.some(message => message.role === 'user') && <DialogDescription>No turns in this conversation.</DialogDescription>}
    </Dialog>}
  </div>;

  function followLatest() {
    cancelAnimationFrame(scrollFrameRef.current);
    scrollFrameRef.current = requestAnimationFrame(() => {
      const scroller = containerRef.current?.querySelector<HTMLElement>('#chatScroll');
      if (isFollowingRef.current && scroller) listRef.current?.scrollTo({ top: scroller.scrollHeight - scroller.clientHeight, behavior: 'instant' });
    });
  }

  function renderGroup(group: MessageGroup, turnIndex: number) {
    if (group.kind === 'activity') return <Activity messages={group.messages} results={results} onZoom={onZoom} expanded={expanded} onExpandedChange={changeExpanded} onOpenSession={onOpenSession} agentIds={agentIds} />;
    if (group.kind === 'pending') return <article aria-label="Sending message" {...stylex.props(styles.message, styles.user)}>{chat.pendingAttachments.map(attachment => attachment.mime.startsWith('image/') ? <img key={attachment.id} src={attachment.url} alt={attachment.name} {...stylex.props(styles.image)} /> : <a key={attachment.id} href={attachment.url} target="_blank" rel="noopener noreferrer" {...stylex.props(styles.fileAttachment)}><FileText size={20} strokeWidth={ICON_STROKE} aria-hidden="true" /><span>{attachment.name}</span></a>)}<div {...stylex.props(styles.userText)}>{pendingPrompt}</div></article>;
    if (group.kind === 'live' && liveAssistant) return <article data-message-id={liveAssistant.streamId} data-message-role="assistant" data-selectable={selectableId === liveAssistant.streamId} tabIndex={0} aria-haspopup="menu" aria-keyshortcuts="Shift+F10" aria-label="Response" aria-busy={!liveAssistant.done} data-streaming={!liveAssistant.done} {...stylex.props(styles.message)}><ResponseMarkdown text={formatCitations({ text: liveAssistant.text, sources, isStreaming: !liveAssistant.done })} sessionId={chat.sessionId} isStreaming={!liveAssistant.done} notify={notify} onZoom={onZoom} onAction={liveAssistant.done ? onDraftAction : undefined} /></article>;
    if (group.kind === 'working') return <div role="status" aria-label="Working" {...stylex.props(styles.working)}><motion.span {...stylex.props(styles.pulse)} animate={{ opacity: shouldReduceMotion ? 1 : [.4, 1, .4] }} transition={{ duration: 1.2, repeat: shouldReduceMotion ? 0 : Infinity }} />Working…</div>;
    if (group.kind === 'queue') {
      const message = chat.queuedMessages[group.index];
      return <QueuedBubble message={message} index={group.index} chat={chat} isEditing={editingId === message.id} isAnotherEditing={hasEditor && editingId !== message.id} editText={editText} onEditTextChange={setEditText} onEditingChange={(isEditing, text) => { if (isEditing) setEditText(text ?? message.prompt); setEditingId(isEditing ? message.id : undefined); }} />;
    }
    if (group.kind === 'paused') return <div role="status" {...stylex.props(styles.working)}>Queue paused<Button disabled={chat.isUpdatingQueue} onClick={() => { void chat.resumeQueue(); }}>Resume</Button></div>;
    if (group.kind !== 'message') return;
    const message = group.message;
    const raw = messageText(message);
    const attachmentMatch = raw.match(attachmentPrompt);
    const text = message.role === 'user' ? attachmentMatch ? raw.slice(attachmentMatch[0].length) : raw : formatCitations({ text: raw, sources });
    const attachments = attachmentMatch ? attachmentMatch[1].trim().split('\n').flatMap(line => { const match = line.match(/^- (.*) → (.+\/([^/]+))$/); return match ? [{ name: match[1], src: '/api/upload/' + encodeURIComponent(match[3]) }] : []; }) : [];
    return <article key={message.seq} data-message-id={message.seq} data-message-role={message.role} data-turn-index={turnIndex} data-selectable={selectableId === String(message.seq)} tabIndex={text ? 0 : undefined} aria-haspopup={text ? 'menu' : undefined} aria-keyshortcuts={text ? 'Shift+F10' : undefined} aria-label={message.role === 'user' ? 'Your message' : 'Response'} {...stylex.props(styles.message, message.role === 'user' && styles.user)}>
      {attachments.map(attachment => /\.(?:png|jpe?g|gif|webp|avif)$/i.test(attachment.src) ? <button key={attachment.src} {...stylex.props(styles.imageButton)} onClick={() => onZoom(attachment.src)}><img src={attachment.src} alt={attachment.name} {...stylex.props(styles.image)} /></button> : <a key={attachment.src} href={attachment.src} target="_blank" rel="noopener noreferrer" {...stylex.props(styles.fileAttachment)}><FileText size={20} strokeWidth={ICON_STROKE} aria-hidden="true" /><span>{attachment.name}</span></a>)}
      {message.role === 'user' ? <div {...stylex.props(styles.userText)}>{text}</div> : <ResponseMarkdown text={text} sessionId={chat.sessionId} notify={notify} onZoom={onZoom} onAction={!hasLiveAssistant && message.seq === lastConversationSeq ? onDraftAction : undefined} />}
      {message.blocks.filter(block => block.type === 'image').map((block, index) => block.type === 'image' ? <button key={index} {...stylex.props(styles.imageButton)} onClick={() => onZoom('/api/media/' + block.mediaId)}><img src={'/api/media/' + block.mediaId} alt="Attachment" loading="lazy" {...stylex.props(styles.image)} /></button> : undefined)}
    </article>;
  }
}

const ResponseMarkdown = memo(function ResponseMarkdown({ text, sessionId, notify, onZoom, onAction, isStreaming = false }: { text: string; sessionId?: string; notify: (text: string, kind?: 'success' | 'error') => void; onZoom: (src: string) => void; onAction?: (text: string) => void; isStreaming?: boolean }) {
  const shouldHighlight = !isStreaming && languageFence.test(text);
  const [plugins, setPlugins] = useState(() => highlightPlugins);
  useEffect(() => {
    if (!shouldHighlight || plugins) return;
    let current = true;
    highlightPromise ??= import('rehype-highlight').then(({ default: highlight }) => {
      // The highlight registry is identical across replies. Reuse its transform.
      const transform = highlight();
      return highlightPlugins = [() => transform];
    }).catch(error => { highlightPromise = undefined; throw error; });
    void highlightPromise.then(value => { if (current) setPlugins(value); }).catch(() => {
      // Code stays readable if its enhancement fails to load.
    });
    return () => { current = false; };
  }, [shouldHighlight, plugins]);
  return <MarkdownContext value={{ text, sessionId, notify, onZoom, onAction, isStreaming }}><div className="markdown"><ReactMarkdown remarkPlugins={markdownPlugins} rehypePlugins={shouldHighlight ? plugins : undefined} components={markdownComponents}>{text}</ReactMarkdown></div></MarkdownContext>;
});

const MarkdownContext = createContext<{ text: string; sessionId?: string; isStreaming: boolean; notify: (text: string, kind?: 'success' | 'error') => void; onZoom: (src: string) => void; onAction?: (text: string) => void }>({ text: '', isStreaming: false, notify: () => {}, onZoom: () => {} });
const markdownComponents: Components = {
  pre: function MarkdownCode({ children, node }) {
    const { text, notify, isStreaming, onAction } = useContext(MarkdownContext);
    return <CodeBlock notify={notify} onAction={onAction} isIncomplete={isStreaming && !/(?:^|\n)\s*(?:`{3,}|~{3,})\s*$/.test(text.slice(node?.position?.start.offset, node?.position?.end.offset))}>{children}</CodeBlock>;
  },
  table: ({ children }) => <div role="region" aria-label="Response table" tabIndex={0} {...stylex.props(styles.tableScroll)}><table>{children}</table></div>,
  img: function MarkdownImage({ src, alt }) {
    const { onZoom, sessionId } = useContext(MarkdownContext);
    const imageSrc = src && sessionId && !/^(?:[a-z][a-z\d+.-]*:|[/#?])/i.test(src) ? `/api/sessions/${encodeURIComponent(sessionId)}/file/${src}` : src;
    return <button {...stylex.props(styles.imageButton)} onClick={() => imageSrc && onZoom(imageSrc)}><img src={imageSrc} alt={alt || 'Attachment'} loading="lazy" {...stylex.props(styles.image)} /></button>;
  },
  a: function MarkdownLink({ href, children, title }) {
    const { sessionId } = useContext(MarkdownContext);
    const pdfHref = href && conversationPdfHref(href, sessionId);
    if (pdfHref && isIOSHomeScreenApp()) return <AttachmentLink href={pdfHref} format="pdf">{children}</AttachmentLink>;
    const format = href?.match(/\.(mp3|mp4)$/i)?.[1].toLowerCase();
    if (href && (format === 'mp3' || format === 'mp4')) {
      const isRelayFile = /^\/api\/(?:sessions\/[A-Za-z0-9]{12,32}\/file\/.+|upload\/[^/]+)$/i.test(href);
      if (isRelayFile) return <AttachmentLink href={href} format={format}>{children}</AttachmentLink>;
      if (sessionId && !/^(?:[a-z][a-z\d+.-]*:|[/#?])/i.test(href)) {
        return <AttachmentLink href={`/api/sessions/${encodeURIComponent(sessionId)}/file/${href}`} format={format}>{children}</AttachmentLink>;
      }
    }
    return <a href={pdfHref || href} title={title} aria-label={title?.startsWith(CITATION_TITLE_PREFIX) ? title : undefined} {...stylex.props(title?.startsWith(CITATION_TITLE_PREFIX) && styles.citation)} target="_blank" rel="noopener noreferrer">{children}</a>;
  },
};

function conversationPdfHref(href: string, sessionId?: string) {
  const path = href.split(/[?#]/, 1)[0];
  if (!/\.pdf$/i.test(path)) return;
  if (/^\/api\/(?:sessions\/[A-Za-z0-9]{12,32}\/file\/.+|native\/files\/sessions\/[A-Za-z0-9]{12,32}\/artifacts\/.+|upload\/[^/]+)$/.test(path)) return href;
  if (!sessionId || /^(?:[a-z][a-z\d+.-]*:|[/\\])/i.test(path)) return;
  const relative = href.replace(/^\.\//, '');
  const segments = relative.split(/[?#]/, 1)[0].split('/');
  if (segments.some(segment => !segment || /^(?:\.|%2e){1,2}$/i.test(segment) || /\\|%2f|%5c/i.test(segment))) return;
  const id = encodeURIComponent(sessionId);
  return segments[0] === 'artifacts' || segments[0] === 'output'
    ? `/api/native/files/sessions/${id}/artifacts/${relative}`
    : `/api/sessions/${id}/file/${relative}`;
}

function AttachmentLink({ href, format, children }: { href: string; format: MediaFormat | 'pdf'; children: ReactNode }) {
  const [isOpen, setOpen] = useState(false);
  const isVideo = format === 'mp4';
  const title = typeof children === 'string' ? children : isVideo ? 'Video preview' : format === 'pdf' ? 'PDF document' : 'Audio preview';
  return <>
    <a href={href} aria-haspopup="dialog" onClick={event => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      setOpen(true);
    }}>{children}</a>
    {isOpen && (format === 'pdf' ? <PdfPreview key={href} href={href} title={title} onClose={() => setOpen(false)} /> : <Dialog title={title} onClose={() => setOpen(false)} disablePointerDismissal={isVideo}>
      <MediaPlayer src={href} title={title} format={format} inlineOnly />
      <FileDownload key={href} href={href} format={format} />
    </Dialog>)}
  </>;
}

const styles = stylex.create({
  turnList: { display: 'flex', flexDirection: 'column', maxHeight: '55svh', overflowY: 'auto', gap: 6 },
  turnButton: { textAlign: 'left', padding: '10px 12px', borderWidth: 0, borderRadius: 12, backgroundColor: tokens.surface, color: tokens.text, fontSize: '.875rem', lineHeight: 1.45, overflowWrap: 'anywhere', cursor: 'pointer' },
  messages: { height: '100%', width: '100%', minWidth: 0 },
  // Keep swipes that start on the floating button in the native scroll container.
  jumpAnchor: { position: 'sticky', top: 'calc(100% - var(--chat-dock-height, 0px))', height: 0, zIndex: 1, pointerEvents: 'none' },
  dockSpace: { height: 'var(--chat-dock-height, 0px)', pointerEvents: 'none' },
  jump: { position: 'absolute', pointerEvents: 'auto', left: '50%', marginLeft: -20, bottom: 10, width: 40, height: 40, borderRadius: '50%', borderWidth: 1, borderStyle: 'solid', borderColor: tokens.border, backgroundColor: tokens.canvas, color: tokens.text, display: 'flex', alignItems: 'center', justifyContent: 'center', boxShadow: '0 2px 6px rgb(0 0 0 / .06)' },
  scroller: { overflowX: 'hidden', overflowAnchor: 'none', overscrollBehaviorY: 'contain', scrollbarWidth: 'thin' },
  row: { display: 'flex', flexDirection: 'column', width: '100%', minWidth: 0, maxWidth: 736, margin: '0 auto', padding: '0 max(20px, env(safe-area-inset-right)) 14px max(20px, env(safe-area-inset-left))', alignItems: 'stretch' },
  activityRow: { paddingBottom: 4 },
  conversationStart: { display: 'flex', justifyContent: 'center', paddingTop: 12, paddingBottom: 4 },
  message: { minWidth: 0, maxWidth: '100%', flexShrink: 0 },
  user: { alignSelf: 'flex-end', backgroundColor: tokens.bubble, borderRadius: 24, padding: '12px 18px', maxWidth: '88%', fontSize: '1rem', lineHeight: 1.55 },
  userText: { fontFamily: 'var(--font-content)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' },
  citation: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', minWidth: 24, minHeight: 24, padding: '0 7px', margin: '0 2px', borderRadius: 12, backgroundColor: { default: tokens.surface, ':hover': tokens.hover }, color: tokens.muted, fontSize: '0.6875rem', fontWeight: 600, lineHeight: 1.3, textDecoration: 'none', verticalAlign: 'middle' },
  code: { minWidth: 0, maxWidth: '100%', borderRadius: 16, borderWidth: 1, borderStyle: 'solid', borderColor: tokens.border, overflow: 'hidden', marginTop: 16, marginBottom: 20, backgroundColor: tokens.surface },
  codeHeader: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '2px 6px 2px 16px', borderBottomWidth: 1, borderBottomStyle: 'solid', borderBottomColor: tokens.border, fontSize: '0.75rem', color: tokens.muted },
  visual: { display: 'block', width: '100%', height: PREVIEW_HEIGHT, maxWidth: '100%', minWidth: 0, borderWidth: 0, backgroundColor: tokens.canvas },
  previewSource: { height: PREVIEW_HEIGHT, overflow: 'auto' },
  tableScroll: { overflowX: 'auto', maxWidth: '100%', minWidth: 0, overscrollBehaviorX: 'contain', marginTop: 16, marginBottom: 20 },
  fileAttachment: { display: 'flex', alignItems: 'center', gap: 10, padding: '12px 0', color: tokens.text, fontSize: '.875rem', overflowWrap: 'anywhere', textDecoration: 'none' },
  imageButton: { borderWidth: 0, padding: 0, backgroundColor: 'transparent', display: 'block', width: '100%', maxWidth: '100%', cursor: 'zoom-in' },
  image: { display: 'block', width: '100%', height: 'clamp(160px, 52vw, 320px)', objectFit: 'contain', borderRadius: 16 },
  diagram: { height: PREVIEW_HEIGHT, margin: 0, padding: 16, overflow: 'auto', maxWidth: '100%', backgroundColor: tokens.mediaWhite },
  working: { display: 'flex', alignItems: 'center', gap: 8, fontSize: '0.875rem', color: tokens.muted, paddingTop: 2 },
  pulse: { display: 'inline-block', width: 8, height: 8, backgroundColor: tokens.text, borderRadius: '50%' },
});
