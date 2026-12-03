import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { ArrowUp, FileText, Plus, Square, X } from 'lucide-react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { tokens } from './tokens.stylex';
import { ICON_STROKE, OPEN_DIALOG_SELECTOR, BrowserIcon, IconButton, Sheet, styles as ui } from './ui';
import type { RunOptions, UploadAttachment, UseChat } from './types';
import { ModelPicker, useModelSelection } from './ModelPicker';
import type { ContextReference } from './ContextPicker';

const ContextPicker = lazy(() => import('./ContextPicker').then(module => ({ default: module.ContextPicker })));

type Attachment = { key: string; preview?: string; name: string; mime: string; upload?: UploadAttachment; hasError?: boolean };
const MAX_ATTACHMENTS = 12;
const COMPACT_DRAFT_HEIGHT = 28;
const MAX_DRAFT_HEIGHT = 160;

export function Composer({ chat, onBrowser, draft, draftKey, setDraft, revision, notify, textSize, uiFont, isKeyboardOpen, runOptions }: {
  chat: UseChat; onBrowser: () => void; draft: string; draftKey: string; setDraft: (value: string) => void; revision: number; notify: (text: string, kind?: 'error' | 'success') => void; textSize: number; uiFont: string; isKeyboardOpen: boolean; runOptions?: RunOptions;
}) {
  const input = useRef<HTMLTextAreaElement>(null);
  const footerRef = useRef<HTMLElement>(null);
  const modelSelection = useModelSelection(chat, notify);
  const shouldReduceMotion = useReducedMotion();
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const [attachmentDrafts, setAttachmentDrafts] = useState<Record<string, Attachment[]>>({});
  const attachmentDraftsRef = useRef(new Map<string, Attachment[]>());
  const attachments = attachmentDrafts[draftKey] ?? [];
  function updateAttachments(key: string, update: (current: Attachment[]) => Attachment[]) {
    const next = update(attachmentDraftsRef.current.get(key) ?? []);
    if (next.length) attachmentDraftsRef.current.set(key, next);
    else attachmentDraftsRef.current.delete(key);
    setAttachmentDrafts(current => {
      if (next.length) return { ...current, [key]: next };
      if (!(key in current)) return current;
      const remaining = { ...current };
      delete remaining[key];
      return remaining;
    });
  }
  const [hasFocus, setFocus] = useState(false);
  const [followUpBehavior, setFollowUpBehavior] = useState<'queue' | 'steer'>('queue');
  useEffect(() => {
    if (!chat.isReady || chat.authError) return;
    const controller = new AbortController();
    async function refreshPreference() {
      try {
        const response = await chat.request('/api/native/workspace/preferences', { signal: controller.signal });
        const value: unknown = await response.json();
        if (typeof value === 'object' && value !== null) setFollowUpBehavior(Reflect.get(value, 'followUpBehavior') === 'steer' ? 'steer' : 'queue');
      } catch { /* Preserve the last known preference while disconnected. */ }
    }
    void refreshPreference();
    window.addEventListener('aside:preferences-changed', refreshPreference);
    return () => { controller.abort(); window.removeEventListener('aside:preferences-changed', refreshPreference); };
  }, [chat.request, chat.isReady, chat.authError]);
  const [isAddingContext, setAddingContext] = useState(false);
  const isExpanded = isKeyboardOpen || hasFocus && matchMedia('(pointer: fine)').matches;
  const draftRef = useRef(draft);
  // A touch submits before iOS can blur the input; its later click must not send again or activate the replacement Stop button.
  const isTouchSubmissionRef = useRef(false);
  const pendingPreviewRevokesRef = useRef<string[]>([]);
  const submittedPreviewRevokesRef = useRef(new Map<string, { canRevoke: boolean; hasUnmounted: boolean }>());
  const revisionRef = useRef(revision);
  const draftKeyRef = useRef(draftKey);
  useLayoutEffect(() => { draftRef.current = draft; draftKeyRef.current = draftKey; }, [draft, draftKey]);
  useEffect(() => {
    if (!chat.recoveredAttachments.length) return;
    const restored = chat.recoveredAttachments.map(upload => ({ key: crypto.randomUUID(), preview: upload.mime.startsWith('image/') ? upload.url : undefined, name: upload.name, mime: upload.mime, upload }));
    updateAttachments(draftKey, current => [...current, ...restored].slice(0, MAX_ATTACHMENTS));
  }, [chat.recoveredAttachments]);
  useEffect(() => {
    revisionRef.current = revision;
    if (!document.querySelector(OPEN_DIALOG_SELECTOR)) input.current?.focus({ preventScroll: true });
  }, [revision]);
  useEffect(() => () => {
    [...[...attachmentDraftsRef.current.values()].flatMap(items => items.flatMap(attachment => attachment.preview ? [attachment.preview] : [])), ...pendingPreviewRevokesRef.current, ...submittedPreviewRevokesRef.current.keys()].forEach(preview => URL.revokeObjectURL(preview));
    submittedPreviewRevokesRef.current.clear();
  }, []);
  function resizeInput() { if (input.current) { input.current.style.height = 'auto'; input.current.style.height = Math.min(input.current.scrollHeight, MAX_DRAFT_HEIGHT) + 'px'; } }
  useLayoutEffect(resizeInput, [draft, textSize, uiFont, isExpanded]);
  useLayoutEffect(() => {
    const footer = footerRef.current;
    if (!footer) return;
    const updateHeight = () => footer.parentElement?.style.setProperty('--composer-height', footer.getBoundingClientRect().height + 'px');
    updateHeight();
    const observer = new ResizeObserver(updateHeight);
    observer.observe(footer);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const area = input.current; if (!area) return;
    let width = area.clientWidth;
    const observer = new ResizeObserver(() => { if (area.clientWidth !== width) { width = area.clientWidth; resizeInput(); } });
    observer.observe(area);
    document.fonts.addEventListener('loadingdone', resizeInput);
    return () => { observer.disconnect(); document.fonts.removeEventListener('loadingdone', resizeInput); };
  }, [isExpanded]);
  const hasIncompleteUpload = attachments.some(attachment => !attachment.upload);
  const hasFailedUpload = attachments.some(attachment => attachment.hasError);
  const hasInput = draft.length > 0 || attachments.length > 0;
  const hasDraftContent = draft.trim().length > 0 || attachments.some(attachment => attachment.upload);
  const canSubmit = chat.isReady && !chat.authError && !chat.isOpening && !modelSelection.isUpdating && (!!chat.sessionId || !!modelSelection.current) && !hasIncompleteUpload && hasDraftContent;
  const shouldQueue = chat.isRunning || chat.queuedMessages.length > 0;
  const submitLabel = shouldQueue ? chat.isRunning && followUpBehavior === 'steer' ? 'Steer message' : 'Queue message' : chat.isSending ? 'Starting response' : 'Send message';
  function flushPreviewRevokes() { pendingPreviewRevokesRef.current.splice(0).forEach(preview => URL.revokeObjectURL(preview)); }
  const markSubmittedPreviewUnmounted = useCallback((preview: string) => {
    const pending = submittedPreviewRevokesRef.current.get(preview);
    if (!pending) return;
    if (pending.canRevoke) {
      URL.revokeObjectURL(preview);
      submittedPreviewRevokesRef.current.delete(preview);
    } else {
      pending.hasUnmounted = true;
    }
  }, []);
  function allowSubmittedPreviewRevokes(sentAttachments: Attachment[]) {
    sentAttachments.forEach(attachment => {
      if (!attachment.preview) return;
      const pending = submittedPreviewRevokesRef.current.get(attachment.preview);
      if (!pending) return;
      if (pending.hasUnmounted) {
        URL.revokeObjectURL(attachment.preview);
        submittedPreviewRevokesRef.current.delete(attachment.preview);
      } else {
        pending.canRevoke = true;
      }
    });
  }

  async function addFiles(files: File[]) {
    const remaining = MAX_ATTACHMENTS - (attachmentDraftsRef.current.get(draftKey)?.length ?? 0);
    if (files.length > remaining) notify(`You can attach up to ${MAX_ATTACHMENTS} files.`, 'error');
    const batch = files.slice(0, remaining).map(file => {
      const isPreviewableImage = /^image\/(jpeg|png|gif|webp)$/.test(file.type);
      const slot = {
        key: crypto.randomUUID(),
        preview: isPreviewableImage ? URL.createObjectURL(file) : undefined,
        name: file.webkitRelativePath || file.name,
        mime: file.type || 'application/octet-stream',
      };
      return { file, slot, isPreviewableImage };
    });
    if (!batch.length) return;
    updateAttachments(draftKey, current => [...current, ...batch.map(({ slot }) => slot)]);
    for (const { file, slot, isPreviewableImage } of batch) {
      if (!attachmentDraftsRef.current.get(draftKey)?.some(attachment => attachment.key === slot.key)) continue;
      try {
        const prepared = isPreviewableImage ? await resizeImage(file) : file;
        const uploadFile = slot.name === prepared.name ? prepared : new File([prepared], slot.name, { type: prepared.type, lastModified: prepared.lastModified });
        const upload = await chat.upload(uploadFile);
        const convertedPreview = !slot.preview && upload.mime === 'image/jpeg' ? upload.url : undefined;
        updateAttachments(draftKey, current => current.map(attachment => attachment.key === slot.key ? {
          ...attachment, upload, mime: upload.mime,
          preview: attachment.preview ?? convertedPreview,
          name: convertedPreview ? upload.name : attachment.name,
        } : attachment));
      } catch {
        updateAttachments(draftKey, current => current.map(attachment => attachment.key === slot.key ? { ...attachment, hasError: true } : attachment));
      }
    }
  }

  function addContext(reference: ContextReference) {
    const area = input.current;
    const start = area?.selectionStart ?? draftRef.current.length;
    const end = area?.selectionEnd ?? start;
    const before = draftRef.current.slice(0, start);
    const after = draftRef.current.slice(end);
    const prefix = before && !/\s$/.test(before) ? ' ' : '';
    const suffix = after && !/^\s/.test(after) ? ' ' : '';
    const next = `${before}${prefix}${reference.value}${suffix}${after}`;
    const cursor = before.length + prefix.length + reference.value.length + suffix.length;
    draftRef.current = next; setDraft(next);
    requestAnimationFrame(() => { area?.focus({ preventScroll: true }); area?.setSelectionRange(cursor, cursor); });
  }

  async function submit() {
    if (!canSubmit) return;
    const sentDraft = draftRef.current; const sentRevision = revisionRef.current;
    const sentAttachments = attachmentDraftsRef.current.get(draftKey) ?? [];
    const uploads = sentAttachments.flatMap(attachment => attachment.upload ? [attachment.upload] : []);
    if (uploads.length !== sentAttachments.length) return;
    sentAttachments.forEach(attachment => { if (attachment.preview) submittedPreviewRevokesRef.current.set(attachment.preview, { canRevoke: false, hasUnmounted: false }); });
    draftRef.current = ''; setDraft('');
    updateAttachments(draftKey, () => []);
    input.current?.blur();
    const accepted = shouldQueue ? await chat.queue(sentDraft, uploads, chat.isRunning && followUpBehavior === 'steer') : await chat.send(sentDraft, uploads, modelSelection.current, runOptions);
    const shouldRestore = !accepted && sentRevision === revisionRef.current && draftKeyRef.current === draftKey;
    if (shouldRestore) {
      sentAttachments.forEach(attachment => { if (attachment.preview) submittedPreviewRevokesRef.current.delete(attachment.preview); });
      updateAttachments(draftKey, current => [...sentAttachments, ...current].slice(0, MAX_ATTACHMENTS));
      if (sentDraft) {
        const restoredDraft = draftRef.current ? sentDraft + '\n\n' + draftRef.current : sentDraft;
        draftRef.current = restoredDraft; setDraft(restoredDraft);
      }
      return;
    }
    allowSubmittedPreviewRevokes(sentAttachments);
  }

  return <footer ref={footerRef} id="composer" {...stylex.props(styles.footer, isExpanded && styles.expandedFooter)} onFocusCapture={() => setFocus(true)} onBlurCapture={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocus(false); }}>
    <div {...stylex.props(styles.tools)}>
      <motion.button type="button" aria-haspopup="dialog" aria-label="Open browser" {...stylex.props(styles.browser, ui.glass)} whileTap={shouldReduceMotion ? undefined : { scale: .96 }} onPointerDown={event => { if (event.pointerType === 'touch') { event.preventDefault(); onBrowser(); } }} onClick={onBrowser}><BrowserIcon size={17} /><span>Browser</span></motion.button>
      <ModelPicker selection={modelSelection} disabled={!chat.isReady || chat.isOpening || chat.isSending || !!chat.authError} isRunning={chat.isRunning} />
    </div>
    <form {...stylex.props(styles.composer, ui.glass, isExpanded && styles.expandedComposer)} onSubmit={event => { event.preventDefault(); void submit(); }} onDragOver={event => event.preventDefault()} onDrop={event => { event.preventDefault(); void addFiles([...event.dataTransfer.files]); }}>
      <AnimatePresence initial={false} onExitComplete={flushPreviewRevokes}>
        {attachments.length > 0 && <motion.div key="attachments" {...stylex.props(styles.attachments)} initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 82 }} exit={{ opacity: 0, height: 0 }} transition={{ duration: .18 }}>
          <AnimatePresence initial={false} onExitComplete={flushPreviewRevokes}>{attachments.map(attachment => <AttachmentItem key={attachment.key} attachment={attachment} onPreviewUnmount={markSubmittedPreviewUnmounted} onRemove={() => { if (attachment.preview) pendingPreviewRevokesRef.current.push(attachment.preview); updateAttachments(draftKey, current => current.filter(item => item.key !== attachment.key)); }} />)}</AnimatePresence>
        </motion.div>}
      </AnimatePresence>
      {hasFailedUpload && <p role="status" {...stylex.props(styles.uploadWarning)}>Remove failed attachments before sending.</p>}
      <div {...stylex.props(styles.inputActions)}><IconButton label="Add to message" aria-haspopup="dialog" style={{ width: 36, height: 36 }} disabled={!chat.isReady || chat.isOpening || !!chat.authError} onClick={() => setAddingContext(true)}><Plus size={24} strokeWidth={ICON_STROKE} /></IconButton></div>
      <textarea ref={input} id="draft" aria-label="Message" placeholder={chat.authError ? 'Connect in Settings' : chat.isRunning ? 'Follow up' : 'Message'} rows={1} value={draft} disabled={!chat.isReady || chat.isOpening || !!chat.authError} {...stylex.props(styles.input, isExpanded && styles.expandedInput)} onChange={event => { draftRef.current = event.target.value; setDraft(event.target.value); }} onPaste={event => { const files = [...event.clipboardData.files]; if (files.length) { event.preventDefault(); void addFiles(files); } }} onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && matchMedia('(pointer: fine)').matches) { event.preventDefault(); void submit(); } }} />
      <div {...stylex.props(styles.submitActions)}>{chat.isRunning && !hasInput
        ? <motion.button key="stop" type="button" aria-label={chat.isStopping ? 'Stopping response' : 'Stop response'} title="Stop response" disabled={chat.isStopping} aria-busy={chat.isStopping} whileTap={shouldReduceMotion ? undefined : { scale: .88 }} {...stylex.props(styles.stop)} onPointerDown={event => { isTouchSubmissionRef.current = false; if (event.pointerType === 'touch') event.preventDefault(); }} onClick={event => { if (event.detail === 0 || !isTouchSubmissionRef.current) void chat.abort(); }}><Square size={13} fill="currentColor" /></motion.button>
        : <motion.button key="send" type="submit" id="send" aria-label={submitLabel} title={submitLabel} disabled={!canSubmit} whileTap={shouldReduceMotion ? undefined : { scale: .88 }} {...stylex.props(styles.send)} onPointerDown={event => { isTouchSubmissionRef.current = event.pointerType === 'touch'; if (isTouchSubmissionRef.current) { event.preventDefault(); void submit(); } }} onClick={event => { if (isTouchSubmissionRef.current && event.detail > 0) event.preventDefault(); }}><ArrowUp size={22} strokeWidth={2.2} /></motion.button>}</div>
      <input ref={fileInput} type="file" accept="image/jpeg,image/png,image/gif,image/webp,image/avif,image/heic,image/heif,.heic,.heif,application/pdf,video/mp4,video/quicktime,video/webm,text/*,.md,.json,.xml,.yaml,.yml,.toml,.js,.jsx,.ts,.tsx,.py,.rb,.go,.rs,.java,.kt,.c,.cc,.cpp,.h,.hpp,.docx,.xlsx,.pptx" multiple hidden onChange={event => { void addFiles([...event.target.files || []]); event.target.value = ''; }} />
      <input ref={element => { folderInput.current = element; element?.setAttribute('webkitdirectory', ''); }} type="file" multiple hidden onChange={event => { void addFiles([...event.target.files || []]); event.target.value = ''; }} />
    </form>
    <AnimatePresence>{isAddingContext && <Suspense key="context" fallback={<Sheet title="Add to message" onClose={() => setAddingContext(false)} isWide><p role="status">Loading attachment options…</p></Sheet>}>
      <ContextPicker request={chat.request} sessionId={chat.sessionId} onSelect={addContext} onChooseFiles={() => fileInput.current?.click()} onChooseFolder={() => folderInput.current?.click()} onClose={() => setAddingContext(false)} />
    </Suspense>}</AnimatePresence>
  </footer>;
}

function AttachmentItem({ attachment, onPreviewUnmount, onRemove }: { attachment: Attachment; onPreviewUnmount: (preview: string) => void; onRemove: () => void }) {
  useEffect(() => () => { if (attachment.preview) onPreviewUnmount(attachment.preview); }, [attachment.preview, onPreviewUnmount]);
  return <motion.div layout {...stylex.props(styles.attachment)} initial={{ opacity: 0, scale: .86, y: 8 }} animate={{ opacity: 1, scale: 1, y: 0 }} exit={{ opacity: 0, scale: .84, y: -6 }} transition={{ duration: .18, ease: [0.22, 1, 0.36, 1] }}>
    {attachment.preview ? <img src={attachment.preview} alt={attachment.name} {...stylex.props(styles.thumbnail)} /> : <div {...stylex.props(styles.fileAttachment)}><FileText size={25} aria-hidden="true" /><span {...stylex.props(styles.fileName)}>{attachment.name}</span></div>}
    {!attachment.upload && <span role="status" aria-label={attachment.name + (attachment.hasError ? ' failed to upload' : ' uploading')} {...stylex.props(styles.uploadState)}>{attachment.hasError ? 'Failed' : 'Uploading…'}</span>}
    <motion.button type="button" {...stylex.props(styles.remove)} whileTap={{ scale: .86 }} aria-label={'Remove ' + attachment.name} onClick={onRemove}><X size={14} strokeWidth={2} /></motion.button>
  </motion.div>;
}

async function resizeImage(file: File) {
  const image = new Image(); const url = URL.createObjectURL(file);
  try {
    image.src = url; await image.decode();
    const scale = Math.min(1, 1600 / Math.max(image.width, image.height));
    if (scale === 1 || file.type === 'image/gif') return file;
    const canvas = document.createElement('canvas'); canvas.width = Math.round(image.width * scale); canvas.height = Math.round(image.height * scale);
    const context = canvas.getContext('2d'); if (!context) throw new Error('Image processing unavailable'); context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const mime = file.type === 'image/jpeg' ? 'image/jpeg' : 'image/png';
    const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(result => result ? resolve(result) : reject(new Error('Image processing failed')), mime, 0.85));
    return new File([blob], file.name.replace(/\.[^.]+$/, '') + (mime === 'image/jpeg' ? '.jpg' : '.png'), { type: blob.type });
  } finally { URL.revokeObjectURL(url); }
}

const styles = stylex.create({
  footer: { position: 'absolute', bottom: 0, left: 0, width: '100%', zIndex: 3, pointerEvents: 'none', padding: '6px max(32px, env(safe-area-inset-right)) var(--composer-bottom-padding, max(18px, env(safe-area-inset-bottom))) max(32px, env(safe-area-inset-left))', '@media (max-width: 375px)': { paddingLeft: 20, paddingRight: 20 } },
  expandedFooter: { paddingLeft: 'max(16px, env(safe-area-inset-left))', paddingRight: 'max(16px, env(safe-area-inset-right))' },
  tools: { display: 'var(--composer-tools-display, none)', alignItems: 'center', justifyContent: 'center', gap: 8, marginBottom: 10, minWidth: 0 },
  composer: { display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr) auto', alignItems: 'center', width: '100%', maxWidth: 736, margin: '0 auto', borderRadius: 30, padding: '2px 4px', minWidth: 0, pointerEvents: 'auto' },
  expandedComposer: { borderRadius: 28, padding: 8 },
  input: { display: 'block', width: '100%', resize: 'none', borderWidth: 0, backgroundColor: 'transparent', color: tokens.text, fontSize: '1rem', lineHeight: 1.5, minHeight: COMPACT_DRAFT_HEIGHT, maxHeight: MAX_DRAFT_HEIGHT, overflowY: 'auto', overflowWrap: 'anywhere', padding: '2px 4px', '::placeholder': { color: tokens.muted } },
  expandedInput: { order: -1, gridColumn: '1 / -1', minHeight: 44, padding: '8px 10px 12px' },
  browser: { display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6, minHeight: 32, padding: '0 10px', borderRadius: 24, color: tokens.text, fontSize: '.6875rem', fontWeight: 500, pointerEvents: 'auto' },
  inputActions: { display: 'flex', alignItems: 'center', gap: 0 },
  submitActions: { display: 'flex', gridColumn: 3, alignItems: 'center', gap: 4, minWidth: 0 },
  stop: { width: 38, height: 38, borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderStyle: 'solid', borderColor: tokens.primary, backgroundColor: tokens.primary, color: tokens.primaryForeground, flexShrink: 0 },
  send: { width: 38, height: 38, borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center', borderWidth: 0, backgroundColor: tokens.primary, color: tokens.primaryForeground, flexShrink: 0 },
  attachments: { order: -2, gridColumn: '1 / -1', display: 'flex', gap: 10, overflowX: 'auto', padding: '0 10px 10px', maxWidth: '100%', minWidth: 0 },
  attachment: { position: 'relative', width: 72, height: 72, flexShrink: 0 },
  thumbnail: { width: '100%', height: '100%', objectFit: 'cover', borderRadius: 14 },
  fileAttachment: { display: 'flex', width: '100%', height: '100%', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 4, padding: 6, borderRadius: 14, backgroundColor: tokens.surface, color: tokens.muted, borderWidth: 1, borderStyle: 'solid', borderColor: tokens.border },
  fileName: { width: '100%', overflow: 'hidden', color: tokens.text, fontSize: '.625rem', lineHeight: 1.2, textAlign: 'center', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  remove: { position: 'absolute', right: -4, top: -4, width: 28, height: 28, borderRadius: '50%', color: tokens.canvas, backgroundColor: tokens.text, borderWidth: 2, borderStyle: 'solid', borderColor: tokens.surface, display: 'flex', alignItems: 'center', justifyContent: 'center' },
  uploadWarning: { order: -1, gridColumn: '1 / -1', margin: '0 10px 4px', color: tokens.danger, fontSize: '.8125rem', overflowWrap: 'anywhere' },
  uploadState: { position: 'absolute', left: 0, bottom: 0, width: '100%', borderRadius: '0 0 14px 14px', padding: 5, backgroundColor: 'rgb(0 0 0 / .6)', color: tokens.mediaWhite, fontSize: '0.625rem', textAlign: 'center' },
});
