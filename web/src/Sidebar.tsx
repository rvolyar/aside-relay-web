import { isRecord, parseProjects } from './responses';
import { APP_NAME } from './brand';
import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { Virtuoso } from 'react-virtuoso';
import { Archive, ArrowDownUp, AtSign, Check, ChevronDown, ChevronRight, Ellipsis, EyeOff, Grid2X2, List, Pin, Plus, Search, Settings2, X } from 'lucide-react';
import type { ChatSession, UseChat } from './types';
import type { SessionMenuTarget } from './SessionMenu';
import { tokens } from './tokens.stylex';
import { DEFAULT_RECENT_CHAT_LIMIT, ICON_STROKE, SESSION_CHANGE_EVENT, SessionSettingsChanged, BrowserIcon, IconButton } from './ui';
import { Button } from './Button';
import { HapticPress } from './haptics';
import { PopoverMenu } from './PopoverMenu';
import { useAutoRefresh } from './useAutoRefresh';

const NATIVE_PAGE_SIZE = 50;
const NATIVE_REFRESH_INTERVAL_MS = 5_000;
const SHORT_RECENT_LIST_LIMIT = 20;
const INITIAL_METADATA_WAIT_MS = 1_000;
const SHOW_PINNED_KEY = 'aside-relay:show-pinned';
const STATUS_FILTERS = [
  { id: 'running', label: 'Running' },
  { id: 'suspended', label: 'Needs attention' },
  { id: 'idle', label: 'Completed' },
  { id: 'interrupted', label: 'Interrupted' },
  { id: 'errored', label: 'Failed' },
];

type Project = ReturnType<typeof parseProjects>[number];
const NO_PROJECTS: Project[] = [];
type SidebarQuery = {
  scope: 'exclude' | 'include' | 'only';
  sort: 'newest' | 'oldest';
  projectIds: readonly (string | null)[];
  statuses: readonly string[];
  query: string;
};
type SidebarSession = ChatSession & { archived?: boolean; projectId?: string; statusLabel?: string; suspensionKind?: string; searchSnippet?: string[] };
type SidebarRow = { kind: 'heading'; key: string; title: string } | { kind: 'session'; session: SidebarSession } | { kind: 'more' };

// Keep metadata available between drawer opens so the visible rows can be laid out immediately.
export function useSidebarMetadata({ request, isReady, authError }: Pick<UseChat, 'request' | 'isReady' | 'authError'>) {
  const [recentLimit, setRecentLimit] = useState<number>();
  const [projects, setProjects] = useState<Project[]>();
  const [didWaitForMetadata, setDidWaitForMetadata] = useState(false);
  const [projectRevision, setProjectRevision] = useState(0);
  const refreshProjects = useCallback(() => setProjectRevision(revision => revision + 1), []);
  const isLoading = isReady && !authError && !didWaitForMetadata && (recentLimit === undefined || projects === undefined);

  useEffect(() => {
    if (!isLoading) return;
    const timer = window.setTimeout(() => setDidWaitForMetadata(true), INITIAL_METADATA_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [isLoading]);

  useEffect(() => {
    if (!isReady || authError) return;
    const controller = new AbortController();
    let generation = 0;
    async function refreshPreference() {
      const currentGeneration = ++generation;
      try {
        const response = await request('/api/native/workspace/preferences', { signal: controller.signal });
        const value: unknown = await response.json();
        const preference = isRecord(value) ? value.sidebarRecentChatLimit : undefined;
        const limit = typeof preference === 'string' ? Number(preference) : preference;
        if (!controller.signal.aborted && currentGeneration === generation && typeof limit === 'number' && Number.isSafeInteger(limit) && limit >= 1 && limit <= 50) setRecentLimit(limit);
      } catch { /* Preserve the last known preference while disconnected. */ }
      finally {
        if (!controller.signal.aborted && currentGeneration === generation) setRecentLimit(current => current ?? DEFAULT_RECENT_CHAT_LIMIT);
      }
    }
    void refreshPreference();
    window.addEventListener('aside:preferences-changed', refreshPreference);
    return () => { controller.abort(); window.removeEventListener('aside:preferences-changed', refreshPreference); };
  }, [request, isReady, authError]);

  useEffect(() => {
    if (!isReady || authError) return;
    const controller = new AbortController();
    void request('/api/native/projects', { cache: 'no-store', signal: controller.signal })
      .then(response => response.json())
      .then(value => { if (!controller.signal.aborted) setProjects(parseProjects(value)); })
      .catch(() => { if (!controller.signal.aborted) setProjects(current => current ?? NO_PROJECTS); });
    return () => controller.abort();
  }, [request, isReady, authError, projectRevision]);

  return { projects: projects ?? NO_PROJECTS, recentLimit: recentLimit ?? DEFAULT_RECENT_CHAT_LIMIT, isLoading, refreshProjects };
}

export function Sidebar({ chat, drafts, metadata, isDrawer, onClose, onNew, onNewIncognito, onOpen, onSettings, onBrowser, onAddContext, onMenu }: {
  chat: UseChat; drafts: Readonly<Record<string, string>>; metadata: ReturnType<typeof useSidebarMetadata>; isDrawer?: boolean; onClose?: () => void; onNew: () => void; onNewIncognito?: () => void; onOpen: (id: string) => void; onSettings: () => void; onBrowser: () => void; onMenu: (target: SessionMenuTarget) => void;
  onAddContext?: () => void;
}) {
  const { projects, recentLimit, refreshProjects } = metadata;
  const [isShowingAll, setShowingAll] = useState(false);
  const [view, setView] = useState<'active' | 'archived'>('active');
  const [layout, setLayout] = useState<'list' | 'card'>('list');
  const [sort, setSort] = useState<'newest' | 'oldest'>('newest');
  const [projectIds, setProjectIds] = useState<(string | null)[]>([]);
  const [statuses, setStatuses] = useState<string[]>([]);
  const [filterMenu, setFilterMenu] = useState<{ kind: 'projects' | 'statuses'; anchor: HTMLButtonElement }>();
  const [showPinned, setShowPinned] = useState(() => {
    try { return localStorage.getItem(SHOW_PINNED_KEY) !== '0'; }
    catch { return true; }
  });
  const [nativeSessions, setNativeSessions] = useState<SidebarSession[]>([]);
  const [resolvedQuery, setResolvedQuery] = useState('');
  const [nextCursor, setNextCursor] = useState<number | null>(null);
  const [isLoadingNative, setLoadingNative] = useState(false);
  const [isLoadingMoreNative, setLoadingMoreNative] = useState(false);
  const [nativeError, setNativeError] = useState(false);
  const [refreshRevision, setRefreshRevision] = useState(0);
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const searchInput = useRef<HTMLInputElement>(null);
  const chatSessionsRef = useRef(chat.sessions);
  const nativeSessionsRef = useRef(nativeSessions);
  const nativeQueryRef = useRef('');
  const activeQueryRef = useRef('');
  const loadMoreControllerRef = useRef<AbortController | undefined>(undefined);
  chatSessionsRef.current = chat.sessions;
  nativeSessionsRef.current = nativeSessions;
  const query = chat.searchQuery.trim();
  const isSearching = !!query;
  const scope = view === 'archived' ? 'only' : isSearching && !isShowingAll ? 'include' : 'exclude';
  const activeQuery = JSON.stringify([scope, sort, projectIds, statuses, query, isShowingAll]);
  activeQueryRef.current = activeQuery;
  const isExpanded = isShowingAll || isSearching;
  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query), 140);
    return () => window.clearTimeout(timer);
  }, [query]);
  const pinnedSessions = chat.sessions.filter(session => !session.archived && session.isPinned);
  const recentSessions = chat.sessions.filter(session => !session.archived && !session.isPinned);
  const chatSessionsRevision = isSearching ? '' : chat.sessions.map(session => `${session.id}:${session.status}:${Number(session.unread)}:${session.mtime}`).join('|');
  const loadNative = useCallback(async (signal: AbortSignal) => {
    if (!isExpanded) return;
    setLoadingNative(true); setNativeError(false);
    try {
      const queryKey = activeQuery;
      const targetCount = nativeQueryRef.current === queryKey ? Math.max(NATIVE_PAGE_SIZE, nativeSessionsRef.current.length) : NATIVE_PAGE_SIZE;
      nativeQueryRef.current = queryKey;
      let cursor = 0; let next: number | null = 0; const items: SidebarSession[] = [];
      while (next != null && items.length < targetCount) {
        const limit = Math.min(200, targetCount - items.length);
        const response = await chat.request(nativeSessionsUrl({ scope, sort, projectIds, statuses, query, cursor, limit }), { cache: 'no-store', signal });
        const result = readNativePage(await response.json(), view === 'archived');
        items.push(...result.items);
        next = result.nextCursor;
        if (next == null || next <= cursor) {
          next = null;
          break;
        }
        cursor = next;
        if (result.items.length === 0) break;
      }
      if (signal.aborted || activeQueryRef.current !== queryKey) return;
      setNativeSessions(items.map(item => ({ ...item, ...chat.pendingSessionSettings(item.id) })));
      setNextCursor(next);
      setResolvedQuery(queryKey);
    } catch {
      if (signal.aborted || activeQueryRef.current !== activeQuery) return;
      const canUseFallback = view === 'active' && !projectIds.length && !statuses.length && !isSearching;
      setNativeError(!canUseFallback);
      setNativeSessions(canUseFallback ? chatSessionsRef.current : []);
      setNextCursor(null);
      setResolvedQuery(activeQuery);
    } finally {
      if (!signal.aborted && activeQueryRef.current === activeQuery) setLoadingNative(false);
    }
  }, [activeQuery, chat.pendingSessionSettings, chat.request, chatSessionsRevision, isExpanded, isSearching, projectIds, query, refreshRevision, scope, sort, statuses, view]);
  useAutoRefresh(loadNative, isSearching ? 15_000 : NATIVE_REFRESH_INTERVAL_MS, isExpanded && (!isSearching || query === debouncedQuery));
  useEffect(() => {
    loadMoreControllerRef.current?.abort();
    loadMoreControllerRef.current = undefined;
    setLoadingMoreNative(false);
  }, [activeQuery]);
  useEffect(() => () => loadMoreControllerRef.current?.abort(), []);
  useEffect(() => {
    const refresh = (event: Event) => {
      if (event instanceof SessionSettingsChanged) {
        setNativeSessions(current => current.map(session =>
          session.id === event.sessionId ? { ...session, ...event.settings } : session,
        ));
      }
      setRefreshRevision(current => current + 1);
    };
    window.addEventListener(SESSION_CHANGE_EVENT, refresh);
    return () => window.removeEventListener(SESSION_CHANGE_EVENT, refresh);
  }, []);
  const isCurrentQuery = resolvedQuery === activeQuery;
  const isLoadingRecent = isDrawer && !isExpanded && metadata.isLoading;
  const currentSessions = isLoadingRecent ? [] : isExpanded
    ? (isCurrentQuery ? nativeSessions.filter(session => scope === 'include' || !!session.archived === (scope === 'only')) : [])
    : [...pinnedSessions, ...recentSessions.slice(0, recentLimit)];
  const visibleSessions = currentSessions.filter(session => isSearching || showPinned || !session.isPinned || session.unread);
  const press = useRef<{ x: number; y: number; timer: ReturnType<typeof setTimeout> } | undefined>(undefined);
  const hasLongPressed = useRef(false);
  useEffect(() => cancelPress, []);
  function cancelPress() { if (press.current) clearTimeout(press.current.timer); press.current = undefined; }
  async function loadMoreNative() {
    if (!isCurrentQuery || nextCursor == null || isLoadingMoreNative) return;
    const queryKey = activeQuery;
    const controller = new AbortController();
    loadMoreControllerRef.current?.abort();
    loadMoreControllerRef.current = controller;
    setLoadingMoreNative(true);
    try {
      const response = await chat.request(nativeSessionsUrl({ scope, sort, projectIds, statuses, query, cursor: nextCursor, limit: NATIVE_PAGE_SIZE }), { cache: 'no-store', signal: controller.signal });
      const result = readNativePage(await response.json(), view === 'archived');
      if (controller.signal.aborted || activeQueryRef.current !== queryKey) return;
      setNativeSessions(current => [...current, ...result.items.filter(item => !current.some(existing => existing.id === item.id)).map(item => ({ ...item, ...chat.pendingSessionSettings(item.id) }))]);
      setNextCursor(result.nextCursor != null && result.nextCursor > nextCursor ? result.nextCursor : null);
    } catch { if (!controller.signal.aborted && activeQueryRef.current === queryKey) setNativeError(true); }
    finally {
      if (loadMoreControllerRef.current === controller) {
        loadMoreControllerRef.current = undefined;
        setLoadingMoreNative(false);
      }
    }
  }
  function targetFor(element: EventTarget) {
    if (!(element instanceof Element)) return;
    const anchor = element.closest<HTMLElement>('button[data-session-id]');
    const session = visibleSessions.find(session => session.id === anchor?.dataset.sessionId);
    return anchor && session ? { id: session.id, title: session.title, anchor, archived: session.archived, projectId: session.projectId, unread: session.unread, status: session.status } : undefined;
  }
  const rows: SidebarRow[] = isSearching
    ? visibleSessions.map(session => ({ kind: 'session', session }))
    : projectRows(visibleSessions, projects, sort, view === 'active');
  if (isExpanded && isCurrentQuery && (nextCursor != null || isLoadingMoreNative)) rows.push({ kind: 'more' });
  const useSimpleList = !!isDrawer && !isExpanded && rows.length > 0 && rows.length <= SHORT_RECENT_LIST_LIMIT;

  function renderRow(row: SidebarRow) {
    if (row.kind === 'heading') return <h2 {...stylex.props(styles.group)}>{row.title}</h2>;
    if (row.kind === 'more') return <Button {...stylex.props(styles.more)} disabled={isLoadingMoreNative} onClick={() => { void loadMoreNative(); }}>{isLoadingMoreNative ? 'Loading…' : 'Show more'}<ChevronRight size={16} /></Button>;
    const session = row.session;
    const hasDraft = !!drafts[session.id]?.trim();
    const isRunning = session.status === 'running' || session.id === chat.sessionId && chat.isRunning;
    const needsAttention = !!session.suspensionKind || session.status === 'suspended' || session.status === 'waiting';
    return <div {...stylex.props(styles.session, layout === 'card' && styles.card, session.id === chat.sessionId && styles.selected)}>
      <button data-session-id={session.id} {...stylex.props(styles.sessionButton, layout === 'card' && styles.cardButton)} title={session.statusLabel ? `${session.title || 'Untitled conversation'} · ${session.statusLabel}` : session.title || 'Untitled conversation'} aria-current={session.id === chat.sessionId ? 'page' : undefined} aria-description={hasDraft ? 'Unsent draft' : undefined} onClick={() => onOpen(session.id)}><span {...stylex.props(styles.sessionCopy)}><span {...stylex.props(styles.sessionTitle)}>{session.title || 'Untitled conversation'}</span>
        {isSearching && session.searchSnippet?.length ? <span {...stylex.props(styles.searchSnippet)} dir="auto">
          {session.searchSnippet.map((text, index) => index % 2
            ? <mark key={index} {...stylex.props(styles.searchMatch)}>{text}</mark>
            : <Fragment key={index}>{text}</Fragment>)}
        </span> : layout === 'card' && session.statusLabel && <span {...stylex.props(styles.statusLabel)}>{session.statusLabel}</span>}</span>{isSearching && session.archived && <Archive size={14} {...stylex.props(styles.archiveIcon)} role="img" aria-label="Archived chat" />}{hasDraft && <span aria-hidden="true" {...stylex.props(styles.draftBadge)}>Draft</span>}{session.isPinned && <Pin {...stylex.props(styles.pin)} size={13} strokeWidth={ICON_STROKE} aria-label="Pinned" />}{isRunning ? <span {...stylex.props(styles.status)} role="img" aria-label="Running"><span {...stylex.props(styles.spinner)} aria-hidden="true" /></span> : needsAttention ? <span {...stylex.props(styles.status)} role="img" aria-label={session.statusLabel || 'Needs attention'}><span {...stylex.props(styles.attention)} /></span> : session.status === 'errored' ? <span {...stylex.props(styles.status)} role="img" aria-label={session.statusLabel || 'Task failed'}><span {...stylex.props(styles.failed)} /></span> : session.unread && session.id !== chat.sessionId ? <span {...stylex.props(styles.status)} role="img" aria-label="Unread"><span {...stylex.props(styles.indicator)} /></span> : undefined}</button>
      <button type="button" {...stylex.props(styles.options)} aria-label={'Options for ' + (session.title || 'conversation')} aria-haspopup="menu" onClick={event => onMenu({ id: session.id, title: session.title, anchor: event.currentTarget, archived: session.archived, projectId: session.projectId, unread: session.unread, status: session.status })}><Ellipsis size={17} strokeWidth={ICON_STROKE} aria-hidden="true" /></button>
    </div>;
  }

  const projectFilters = [
    { id: null, label: 'No project' },
    ...projects.filter(project => !project.archivedAt || view === 'archived').map(project => ({ id: project.id, label: project.name })),
  ];
  function changePinnedVisibility(visible: boolean) {
    setShowPinned(visible);
    try { localStorage.setItem(SHOW_PINNED_KEY, visible ? '1' : '0'); }
    catch { /* The current view still works without persistent storage. */ }
  }
  return <aside {...stylex.props(styles.sidebar)} aria-label="Conversations" onPointerDown={event => {
    cancelPress(); hasLongPressed.current = false;
    if (event.button !== 0 || !event.isPrimary) return;
    const target = targetFor(event.target); if (!target) return;
    const { clientX: x, clientY: y } = event;
    press.current = { x, y, timer: setTimeout(() => { hasLongPressed.current = true; window.getSelection()?.removeAllRanges(); onMenu({ ...target, point: { x, y } }); cancelPress(); }, 500) };
  }} onPointerMove={event => { if (press.current && Math.hypot(event.clientX - press.current.x, event.clientY - press.current.y) > 8) cancelPress(); }} onPointerUp={cancelPress} onPointerCancel={cancelPress} onPointerLeave={cancelPress} onClickCapture={event => { if (hasLongPressed.current) { event.preventDefault(); event.stopPropagation(); hasLongPressed.current = false; } }} onContextMenu={event => {
    const target = targetFor(event.target); if (!target) return;
    event.preventDefault(); cancelPress(); hasLongPressed.current = true; onMenu({ ...target, point: { x: event.clientX, y: event.clientY } });
  }} onKeyDown={event => {
    if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
    const target = targetFor(event.target); if (!target) return;
    event.preventDefault(); onMenu(target);
  }}>
    <div {...stylex.props(styles.top)}><span {...stylex.props(styles.brand)}><img src="/icons/mark.svg" width={24} height={24} alt="" aria-hidden="true" />{APP_NAME}</span>{isDrawer && <IconButton haptic label="Close conversations" onClick={onClose}><X size={22} strokeWidth={ICON_STROKE} /></IconButton>}</div>
    <div {...stylex.props(styles.newChatRow)}><HapticPress grow><button {...stylex.props(styles.newChat)} onClick={onNew}><Plus size={20} strokeWidth={ICON_STROKE} />New chat</button></HapticPress>{onNewIncognito && <HapticPress><button type="button" aria-label="New incognito chat" {...stylex.props(styles.incognito)} onClick={onNewIncognito}><EyeOff size={17} strokeWidth={ICON_STROKE} aria-hidden="true" />Incognito</button></HapticPress>}</div>
    <form role="search" aria-label="Conversation search" {...stylex.props(styles.search)}
      onSubmit={event => { event.preventDefault(); searchInput.current?.blur(); }}
      onClick={event => { if (event.target === event.currentTarget) searchInput.current?.focus({ preventScroll: true }); }}>
      <Search size={17} strokeWidth={ICON_STROKE} aria-hidden="true" {...stylex.props(styles.searchIcon)} />
      <input ref={searchInput} inputMode="search" enterKeyHint="search" maxLength={300} aria-label="Search conversations"
        placeholder="Search chats and messages" value={chat.searchQuery} onChange={event => chat.setSearchQuery(event.target.value)}
        {...stylex.props(styles.searchInput)} />
      {chat.searchQuery && <button type="button" {...stylex.props(styles.clear)} aria-label="Clear search"
        onMouseDown={event => event.preventDefault()}
        onClick={() => { chat.setSearchQuery(''); searchInput.current?.focus({ preventScroll: true }); }}>
        <X size={16} strokeWidth={ICON_STROKE} aria-hidden="true" />
      </button>}
    </form>
    {isShowingAll && <div {...stylex.props(styles.controls)}>
      <div {...stylex.props(styles.segment)}><button type="button" aria-pressed={view === 'active'} {...stylex.props(styles.control, view === 'active' && styles.activeControl)} onClick={() => setView('active')}>Chats</button><button type="button" aria-pressed={view === 'archived'} {...stylex.props(styles.control, view === 'archived' && styles.activeControl)} onClick={() => setView('archived')}><span>Archive</span></button></div>
      <IconButton label={sort === 'newest' ? 'Newest first' : 'Oldest first'} onClick={() => setSort(current => current === 'newest' ? 'oldest' : 'newest')}><ArrowDownUp size={17} strokeWidth={ICON_STROKE} /></IconButton>
      <IconButton label={layout === 'list' ? 'Card view' : 'List view'} onClick={() => setLayout(current => current === 'list' ? 'card' : 'list')}>{layout === 'list' ? <Grid2X2 size={17} strokeWidth={ICON_STROKE} /> : <List size={17} strokeWidth={ICON_STROKE} />}</IconButton>
      <div {...stylex.props(styles.filters)}>
        <button type="button" aria-label="Filter by project" aria-haspopup="menu" aria-expanded={filterMenu?.kind === 'projects'}
          {...stylex.props(styles.filterButton, !!projectIds.length && styles.filterActive)}
          onClick={event => setFilterMenu(filterMenu?.kind === 'projects' ? undefined : { kind: 'projects', anchor: event.currentTarget })}>
          <span {...stylex.props(styles.filterLabel)}>{filterLabel(projectIds, projectFilters, 'All projects', 'projects')}</span>
          <ChevronDown size={14} strokeWidth={ICON_STROKE} aria-hidden="true" />
        </button>
        <button type="button" aria-label="Filter by status" aria-haspopup="menu" aria-expanded={filterMenu?.kind === 'statuses'}
          {...stylex.props(styles.filterButton, !!statuses.length && styles.filterActive)}
          onClick={event => setFilterMenu(filterMenu?.kind === 'statuses' ? undefined : { kind: 'statuses', anchor: event.currentTarget })}>
          <span {...stylex.props(styles.filterLabel)}>{filterLabel(statuses, STATUS_FILTERS, 'All statuses', 'statuses')}</span>
          <ChevronDown size={14} strokeWidth={ICON_STROKE} aria-hidden="true" />
        </button>
        <label {...stylex.props(styles.pinnedToggle)}>
          <input type="checkbox" aria-label="Show pinned conversations" {...stylex.props(styles.pinnedCheckbox)}
            checked={showPinned} onChange={event => changePinnedVisibility(event.currentTarget.checked)} />
          Pinned
        </label>
      </div>
    </div>}
    {filterMenu?.kind === 'projects' && <FilterMenu anchor={filterMenu.anchor} label="Projects" allLabel="All projects"
      options={projectFilters} selected={projectIds} onChange={setProjectIds} onClose={() => setFilterMenu(undefined)} />}
    {filterMenu?.kind === 'statuses' && <FilterMenu anchor={filterMenu.anchor} label="Statuses" allLabel="All statuses"
      options={STATUS_FILTERS} selected={statuses} onChange={setStatuses} onClose={() => setFilterMenu(undefined)} />}
    <div {...stylex.props(styles.list)}>
      {useSimpleList ? <div {...stylex.props(styles.recentScroller)}>
        {rows.map(row => <Fragment key={rowKey(row)}>{renderRow(row)}</Fragment>)}
      </div> : rows.length > 0 &&
        <Virtuoso data={rows} initialItemCount={12} defaultItemHeight={isSearching || layout === 'card' ? 76 : 50} increaseViewportBy={150}
          style={{ height: '100%' }} computeItemKey={(_, row) => rowKey(row)} itemContent={(_, row) => renderRow(row)} />}
      {!rows.length && <p role="status" {...stylex.props(styles.empty)}>{isLoadingRecent || isExpanded && (isLoadingNative || !isCurrentQuery) ? 'Loading conversations…' : nativeError ? 'Could not load conversations.' : chat.isLoadingSessions ? 'Loading conversations…' : chat.authError ? 'Connect in Settings to see your conversations.' : chat.searchQuery || projectIds.length || statuses.length ? 'No matching conversations' : view === 'archived' ? 'No archived conversations.' : 'Your conversations will appear here.'}</p>}
    </div>
    {!isLoadingRecent && !chat.searchQuery.trim() && (isShowingAll || !showPinned || recentSessions.length > recentLimit || chat.hasMore) && <div {...stylex.props(styles.showAll)}>
      <Button aria-expanded={isShowingAll} onClick={() => { if (!isShowingAll) refreshProjects(); setShowingAll(!isShowingAll); setView('active'); setProjectIds([]); setStatuses([]); setFilterMenu(undefined); }}>{isShowingAll ? 'Show recent' : 'Show all'}<ChevronRight size={16} aria-hidden="true" /></Button>
    </div>}
    <div {...stylex.props(styles.bottom)}>
      <HapticPress fullWidth><button {...stylex.props(styles.nav)} onClick={onBrowser}><BrowserIcon size={19} />Browser</button></HapticPress>
      {onAddContext && <HapticPress fullWidth><button type="button" aria-haspopup="dialog" {...stylex.props(styles.nav)} onClick={onAddContext}><AtSign size={19} strokeWidth={ICON_STROKE} aria-hidden="true" />Add context</button></HapticPress>}
      <HapticPress fullWidth><button {...stylex.props(styles.nav)} onClick={onSettings}><Settings2 size={19} strokeWidth={ICON_STROKE} />Settings<span {...stylex.props(styles.connection, chat.isConnected && styles.connected)} role="img" aria-label={chat.isConnected ? 'Connected' : 'Disconnected'} /></button></HapticPress>
    </div>
  </aside>;
}

function rowKey(row: SidebarRow) {
  if (row.kind === 'heading') return row.key;
  return row.kind === 'more' ? 'load-more' : `session:${row.session.id}`;
}

function projectRows(sessions: SidebarSession[], projects: Project[], sort: SidebarQuery['sort'], prioritizePinned: boolean): SidebarRow[] {
  const projectDetails = new Map(projects.map(({ id, name }, index) => [id, { name, index }]));
  const sections = new Map<string | undefined, SidebarSession[]>();
  for (const session of sessions) {
    const section = sections.get(session.projectId);
    if (section) section.push(session);
    else sections.set(session.projectId, [session]);
  }

  const orderedSections = [...sections].sort(([left], [right]) => {
    if (left === undefined) return 1;
    if (right === undefined) return -1;
    return (projectDetails.get(left)?.index ?? Infinity) - (projectDetails.get(right)?.index ?? Infinity)
      || left.localeCompare(right);
  });
  return orderedSections.flatMap(([id, items]) => {
    items.sort((left, right) =>
      (prioritizePinned ? Number(right.isPinned) - Number(left.isPinned) : 0)
      || (sort === 'newest' ? right.mtime - left.mtime : left.mtime - right.mtime),
    );
    const rows = items.map(session => ({ kind: 'session' as const, session }));
    if (id === undefined && projects.length === 0 && sections.size === 1) return rows;
    return [
      { kind: 'heading', key: id === undefined ? 'unassigned' : `project:${id}`, title: id === undefined ? 'No project' : projectDetails.get(id)?.name ?? 'Project unavailable' },
      ...rows,
    ];
  });
}

function filterLabel<T>(selected: readonly T[], options: readonly { id: T; label: string }[], allLabel: string, plural: string) {
  if (!selected.length) return allLabel;
  if (selected.length === 1) return options.find(option => option.id === selected[0])?.label ?? `1 ${plural === 'projects' ? 'project' : 'status'}`;
  return `${selected.length} ${plural}`;
}

function FilterMenu<T extends string | null>({ anchor, label, allLabel, options, selected, onChange, onClose }: {
  anchor: HTMLElement;
  label: string;
  allLabel: string;
  options: readonly { id: T; label: string }[];
  selected: readonly T[];
  onChange: (values: T[]) => void;
  onClose: () => void;
}) {
  return <PopoverMenu anchor={anchor} label={label} onClose={onClose}>
    <button type="button" role="menuitemcheckbox" aria-checked={!selected.length} {...stylex.props(styles.filterItem)}
      onClick={() => onChange([])}>
      <span>{allLabel}</span>{!selected.length && <Check size={18} aria-hidden="true" {...stylex.props(styles.filterCheck)} />}
    </button>
    {options.map(({ id, label: optionLabel }) => {
      const checked = selected.includes(id);
      return <button key={id == null ? 'unassigned' : `option:${id}`} type="button" role="menuitemcheckbox" aria-checked={checked}
        {...stylex.props(styles.filterItem)} onClick={() => onChange(checked ? selected.filter(value => value !== id) : [...selected, id])}>
        <span>{optionLabel}</span>{checked && <Check size={18} aria-hidden="true" {...stylex.props(styles.filterCheck)} />}
      </button>;
    })}
  </PopoverMenu>;
}

function nativeSessionsUrl({ scope, sort, projectIds, statuses, query, cursor, limit }: SidebarQuery & { cursor: number; limit: number }) {
  const params = new URLSearchParams({ limit: String(limit), cursor: String(cursor), archived: scope, parent: 'root', sort });
  if (query.trim()) params.set('q', query.trim());
  for (const id of projectIds) {
    if (id === null) params.set('noProject', 'true');
    else params.append('projectId', id);
  }
  for (const status of statuses) params.append('status', status);
  return '/api/native/sessions?' + params;
}

function readNativePage(value: unknown, isArchived: boolean) {
  if (!isRecord(value)) return { items: [], nextCursor: null };
  const list = value.items ?? value.sessions;
  if (!Array.isArray(list)) return { items: [], nextCursor: null };
  const items = list.flatMap((item): SidebarSession[] => {
    if (!isRecord(item)) return [];
    const id = item.id;
    if (typeof id !== 'string') return [];
    const updatedAt = stringValue(item.updatedAt) || new Date(0).toISOString();
    const seconds = dateSeconds(item.mtime ?? updatedAt);
    const status = stringValue(item.status) || 'idle';
    const searchSnippet = Array.isArray(item.searchSnippet) ? item.searchSnippet.map(stringValue) : undefined;
    return [{ id, title: stringValue(item.title) || 'Untitled conversation', status, unread: Boolean(item.unread), isPinned: Boolean(item.pinned ?? item.isPinned), updatedAt, mtime: seconds, preview: stringValue(item.preview), lastPrompt: stringValue(item.lastPrompt), bytes: 0, hasLog: true, archived: item.archived === true || isArchived, projectId: stringValue(item.projectId) || undefined, statusLabel: stringValue(item.statusLabel) || statusLabel(status), suspensionKind: stringValue(item.suspensionKind) || undefined, searchSnippet }];
  });
  const cursor = value.nextCursor;
  return { items, nextCursor: typeof cursor === 'number' && Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : null };
}

function stringValue(value: unknown) { return typeof value === 'string' ? value : ''; }
function statusLabel(status: string) {
  return ({ running: 'Running', suspended: 'Waiting for you', waiting: 'Waiting for you', interrupted: 'Interrupted', errored: 'Task failed', idle: 'Idle' } as Record<string, string>)[status] ?? status;
}
function dateSeconds(value: unknown) {
  if (typeof value === 'number' && Number.isFinite(value)) return value > 1_000_000_000_000 ? value / 1000 : value;
  const milliseconds = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isFinite(milliseconds) ? milliseconds / 1000 : 0;
}

const spin = stylex.keyframes({ to: { transform: 'rotate(360deg)' } });

const styles = stylex.create({
  sidebar: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, width: '100%', backgroundColor: tokens.surface, paddingTop: 'env(safe-area-inset-top)', paddingBottom: 'env(safe-area-inset-bottom)', minWidth: 0 },
  top: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', height: 68, padding: '8px 16px 8px 24px', flexShrink: 0 },
  brand: { display: 'flex', alignItems: 'center', gap: 8, fontSize: '1.3125rem', fontWeight: 650, letterSpacing: '-.5px' },
  incognito: { display: 'inline-flex', alignItems: 'center', gap: 5, minHeight: 44, padding: '0 8px', borderWidth: 0, borderRadius: 12, backgroundColor: { default: 'transparent', ':hover': tokens.hover }, color: tokens.muted, fontSize: '.75rem', fontWeight: 550 },
  draftBadge: { flexShrink: 0, padding: '3px 6px', borderWidth: 1, borderStyle: 'solid', borderColor: tokens.border, borderRadius: 7, backgroundColor: tokens.canvas, color: tokens.muted, fontSize: '.6875rem', lineHeight: 1.1, fontWeight: 600 },
  newChatRow: { display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0, margin: '0 14px 12px' },
  newChat: { display: 'flex', alignItems: 'center', gap: 12, minHeight: 48, flex: 1, padding: '0 14px', borderWidth: 0, borderRadius: 14, backgroundColor: { default: tokens.canvas, ':hover': tokens.hover }, color: tokens.text, fontSize: '0.875rem', fontWeight: 550 },
  search: { display: 'grid', gridTemplateColumns: '17px minmax(0, 1fr) 44px', alignItems: 'center', gap: 8, margin: '0 14px 10px', paddingInlineStart: 12, borderRadius: 14, borderWidth: 1, borderStyle: 'solid', borderColor: { default: tokens.border, ':focus-within': tokens.muted }, backgroundColor: tokens.canvas, color: tokens.muted, flexShrink: 0 },
  searchIcon: { pointerEvents: 'none' },
  searchInput: { borderWidth: 0, backgroundColor: 'transparent', color: tokens.text, width: '100%', minWidth: 0, minHeight: 44, fontSize: 'max(16px, 1rem)', padding: '0', outlineStyle: { ':focus-visible': 'none' }, '::placeholder': { color: tokens.muted, opacity: 1 } },
  clear: { display: 'grid', placeItems: 'center', borderWidth: 0, borderRadius: 12, color: tokens.muted, backgroundColor: { default: 'transparent', ':hover': tokens.hover }, minHeight: 44 },
  list: { flex: 1, overflow: 'hidden', minHeight: 0, padding: '0 14px 16px', overscrollBehavior: 'contain' },
  recentScroller: { height: '100%', overflowY: 'auto', overscrollBehavior: 'contain' },
  controls: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 4, padding: '0 14px 10px', flexShrink: 0 },
  segment: { display: 'flex', minWidth: 0, flex: 1, padding: 2, borderRadius: 12, backgroundColor: tokens.canvas },
  control: { minHeight: 36, flex: 1, minWidth: 0, padding: '0 8px', borderWidth: 0, borderRadius: 10, color: tokens.muted, backgroundColor: 'transparent', fontSize: '0.75rem' },
  activeControl: { color: tokens.text, backgroundColor: tokens.hover },
  filters: { display: 'flex', alignItems: 'center', flexBasis: '100%', gap: 4, minWidth: 0 },
  filterButton: { display: 'flex', flex: 1, alignItems: 'center', justifyContent: 'space-between', gap: 4, minWidth: 0, minHeight: 44,
    padding: '0 8px', borderWidth: 1, borderStyle: 'solid', borderColor: tokens.border, borderRadius: 10,
    backgroundColor: tokens.canvas, color: tokens.text, fontFamily: tokens.font, fontSize: '0.75rem',
    outlineStyle: { ':focus-visible': 'solid' }, outlineColor: tokens.primary, outlineWidth: 2 },
  filterActive: { borderColor: tokens.primary, color: tokens.primary },
  filterLabel: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  filterItem: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, minHeight: 44,
    width: '100%', padding: '8px 12px', borderWidth: 0, borderRadius: 14, textAlign: 'left', color: tokens.text,
    backgroundColor: { default: 'transparent', ':hover': tokens.hover }, fontSize: '0.875rem', overflowWrap: 'anywhere',
    outlineStyle: { ':focus-visible': 'solid' }, outlineColor: tokens.primary, outlineWidth: 2 },
  filterCheck: { color: tokens.primary, flexShrink: 0 },
  pinnedToggle: { display: 'flex', alignItems: 'center', flexShrink: 0, gap: 4, minHeight: 44, padding: '0 4px', color: tokens.text, fontSize: '0.75rem' },
  pinnedCheckbox: { appearance: 'auto', WebkitAppearance: 'auto', accentColor: tokens.primary,
    outlineStyle: { ':focus-visible': 'solid' }, outlineColor: tokens.primary, outlineWidth: 2, width: 17, height: 17, margin: 0, flexShrink: 0 },
  group: { minHeight: 42, margin: 0, padding: '15px 12px 7px', fontSize: '0.875rem', color: tokens.text, fontWeight: 650 },
  session: { display: 'flex', alignItems: 'center', minWidth: 0, borderRadius: 12, marginBottom: 2, backgroundColor: { default: 'transparent', ':hover': tokens.hover } },
  card: { minHeight: 68, marginBottom: 8, borderWidth: 1, borderStyle: 'solid', borderColor: tokens.border, backgroundColor: tokens.canvas },
  selected: { backgroundColor: tokens.hover },
  sessionButton: { display: 'flex', alignItems: 'center', gap: 6, textAlign: 'left', flex: 1, minWidth: 0, minHeight: 48, padding: '10px 4px 10px 12px', borderWidth: 0, backgroundColor: 'transparent', color: tokens.text, fontSize: '0.875rem' },
  cardButton: { minHeight: 68 },
  sessionCopy: { display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0, flex: 1 },
  sessionTitle: { whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
  statusLabel: { fontSize: '0.6875rem', color: tokens.muted, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
  searchSnippet: { display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 2, overflow: 'hidden', overflowWrap: 'anywhere', color: tokens.muted, fontSize: '0.75rem', lineHeight: 1.35 },
  searchMatch: { color: tokens.text, backgroundColor: 'transparent', fontWeight: 700 },
  archiveIcon: { flexShrink: 0, color: tokens.muted },
  options: { display: 'flex', alignItems: 'center', justifyContent: 'center', width: 36, height: 44, flexShrink: 0, borderWidth: 0, backgroundColor: 'transparent', color: tokens.muted },
  pin: { color: tokens.primary, flexShrink: 0 },
  status: { display: 'flex', alignItems: 'center', justifyContent: 'center', width: 14, height: 14, flexShrink: 0 },
  spinner: { width: '100%', height: '100%', borderRadius: '50%', borderWidth: 2, borderStyle: 'solid', borderColor: tokens.primary, borderTopColor: 'transparent', animationName: { default: spin, '@media (prefers-reduced-motion: reduce)': 'none' }, animationDuration: '800ms', animationTimingFunction: 'linear', animationIterationCount: 'infinite' },
  indicator: { width: 6, height: 6, borderRadius: '50%', backgroundColor: tokens.primary, flexShrink: 0 },
  attention: { width: 8, height: 8, borderRadius: '50%', borderWidth: 2, borderStyle: 'solid', borderColor: tokens.primary, flexShrink: 0 },
  failed: { width: 7, height: 7, borderRadius: '50%', backgroundColor: tokens.danger, flexShrink: 0 },
  bottom: { display: 'var(--sidebar-actions-display, block)', borderTopWidth: 1, borderTopStyle: 'solid', borderTopColor: tokens.border, padding: '10px 14px', flexShrink: 0 },
  nav: { display: 'flex', alignItems: 'center', gap: 12, minHeight: 48, width: '100%', borderWidth: 0, backgroundColor: { default: 'transparent', ':hover': tokens.hover }, color: tokens.text, padding: '0 12px', borderRadius: 12, fontSize: '0.875rem', textAlign: 'left' },
  connection: { width: 6, height: 6, borderRadius: '50%', backgroundColor: tokens.muted, marginLeft: 'auto' },
  connected: { backgroundColor: tokens.primary },
  empty: { fontSize: '0.875rem', lineHeight: 1.6, color: tokens.muted, padding: 12 },
  more: { marginTop: 12, width: '100%', backgroundColor: 'transparent' },
  showAll: { display: 'var(--sidebar-actions-display, grid)', margin: '0 14px 12px', flexShrink: 0 },
});
