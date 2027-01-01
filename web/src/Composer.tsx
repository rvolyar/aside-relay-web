import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type RefCallback } from 'react';
import * as stylex from '@stylexjs/stylex';
import { ArrowUp, FileAudio, FileText, FileVideo, LoaderCircle, Mic, Plus, Square, X } from 'lucide-react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { tokens } from './tokens.stylex';
import { ICON_STROKE, OPEN_DIALOG_SELECTOR, BrowserIcon, IconButton, Sheet, styles as ui } from './ui';
import type { RunOptions, UploadAttachment, UseChat } from './types';
import { ModelPicker, useModelSelection } from './ModelPicker';
import type { ContextReference } from './ContextPicker';
import { useVoiceDictation } from './useVoiceDictation';
import { HapticPress, HapticTarget } from './haptics';
import { ATTACHMENT_ACCEPT, deduplicateClipboardImages, hasFileItems, hasLocalFileReference, readTransferFiles } from './attachmentInputs';

const ContextPicker = lazy(() => import('./ContextPicker').then(module => ({ default: module.ContextPicker })));

type Attachment = { key: string; preview?: string; name: string; mime: string; upload?: UploadAttachment; hasError?: boolean };
type DictationTarget = { draftKey: string; revision: number; focusDraft?: boolean; send?: { draft: string; attachments?: Attachment[] } };
const MAX_ATTACHMENTS = 12;
const COMPACT_DRAFT_HEIGHT = 28;
const MAX_DRAFT_HEIGHT = 160;
const METER_BARS = 20;

export function Composer({ chat, onBrowser, draft, draftKey, setDraft, revision, notify, textSize, uiFont, keyboardSize, runOptions, activitySlotRef, useNativeFilePicker, isAddingContext, onOpenContext, onCloseContext }: {
  chat: UseChat; onBrowser: () => void; draft: string; draftKey: string; setDraft: (value: string | ((current: string) => string)) => void; revision: number; notify: (text: string, kind?: 'error' | 'success') => void; textSize: number; uiFont: string; keyboardSize: 'closed' | 'normal' | 'compact'; runOptions?: RunOptions;
  activitySlotRef: RefCallback<HTMLDivElement>;
  useNativeFilePicker: boolean;
  isAddingContext: boolean;
  onOpenContext: () => void;
  onCloseContext: () => void;
}) {
  const input = useRef<HTMLTextAreaElement>(null);
  const modelSelection = useModelSelection(chat, notify);
  const shouldReduceMotion = useReducedMotion();
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const [attachmentDrafts, setAttachmentDrafts] = useState<Record<string, Attachment[]>>({});
  const attachmentDraftsRef = useRef(new Map<string, Attachment[]>());
  const [clipboardReads, setClipboardReads] = useState(() => new Map<string, number>());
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
  const isNewChat = !chat.sessionId;
  const isMobileKeyboard = keyboardSize !== 'closed';
  const draftHeightLimit = keyboardSize === 'compact' ? 48 : isMobileKeyboard ? 76 : MAX_DRAFT_HEIGHT;
  const isExpanded = hasFocus && matchMedia('(pointer: fine)').matches;
  const isInputDisabled = !chat.isReady || (chat.isOpening && !chat.isShowingCachedHistory) || !!chat.authError;
  const dictation = useVoiceDictation(chat.request, chat.isReady && !chat.authError, chat.isOpening, draftKey, revision);
  const dictationState = dictation.state;
  const isDictating = !!dictationState && dictationState.phase !== 'error';
  const micButton = useRef<HTMLButtonElement>(null);
  const cancelDictationButton = useRef<HTMLButtonElement>(null);
  const completeDictationRef = useRef<(text: string, target: DictationTarget) => void>(undefined);
  const draftRef = useRef(draft);
  // A touch submits before iOS can blur the input; its later click must not send again or activate the replacement Stop button.
  const isTouchSubmissionRef = useRef(false);
  const pendingPreviewRevokesRef = useRef<string[]>([]);
  const submittedPreviewRevokesRef = useRef(new Map<string, { canRevoke: boolean; hasUnmounted: boolean }>());
  const revisionRef = useRef(revision);
  const draftKeyRef = useRef(draftKey);
  useLayoutEffect(() => { draftRef.current = draft; draftKeyRef.current = draftKey; revisionRef.current = revision; }, [draft, draftKey, revision]);
  useEffect(() => {
    const attachments = chat.recoveredDraft?.attachments;
    if (!attachments?.length) return;
    const restored = attachments.map(upload => ({ key: crypto.randomUUID(), preview: upload.mime.startsWith('image/') ? upload.url : undefined, name: upload.name, mime: upload.mime, upload }));
    updateAttachments(draftKey, current => [...current, ...restored].slice(0, MAX_ATTACHMENTS));
  }, [chat.recoveredDraft]);
  useLayoutEffect(() => {
    if (input.current === document.activeElement) input.current?.blur();
  }, [draftKey, revision]);
  useEffect(() => () => {
    [...[...attachmentDraftsRef.current.values()].flatMap(items => items.flatMap(attachment => attachment.preview ? [attachment.preview] : [])), ...pendingPreviewRevokesRef.current, ...submittedPreviewRevokesRef.current.keys()].forEach(preview => URL.revokeObjectURL(preview));
    submittedPreviewRevokesRef.current.clear();
  }, []);
  function resizeInput() { if (input.current) { input.current.style.height = 'auto'; input.current.style.height = Math.min(input.current.scrollHeight, draftHeightLimit) + 'px'; } }
  useLayoutEffect(resizeInput, [draft, textSize, uiFont, isExpanded, draftHeightLimit, dictationState?.phase]);
  useEffect(() => {
    const area = input.current; if (!area) return;
    let width = area.clientWidth;
    let frame = 0;
    const observer = new ResizeObserver(() => {
      if (area.clientWidth === width) return;
      width = area.clientWidth;
      cancelAnimationFrame(frame);
      // Changing the observed textarea's height in this callback causes a WebKit layout loop.
      frame = requestAnimationFrame(resizeInput);
    });
    observer.observe(area);
    document.fonts.addEventListener('loadingdone', resizeInput);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      document.fonts.removeEventListener('loadingdone', resizeInput);
    };
  }, [isExpanded, draftHeightLimit, isDictating]);
  const hasIncompleteUpload = clipboardReads.has(draftKey) || attachments.some(attachment => !attachment.upload);
  const hasFailedUpload = attachments.some(attachment => attachment.hasError);
  const hasInput = draft.length > 0 || attachments.length > 0;
  const hasDraftContent = draft.trim().length > 0 || attachments.some(attachment => attachment.upload);
  const canSend = !isInputDisabled && !chat.isOpening && !chat.isShowingCachedHistory && !modelSelection.isUpdating && (!!chat.sessionId || !!modelSelection.current) && !hasIncompleteUpload;
  const canSubmit = canSend && hasDraftContent && !isDictating;
  const shouldQueue = chat.isRunning || chat.queuedMessages.length > 0;
  const canSendDictation = canSend && (!chat.isSending || shouldQueue);
  const followUpAction = shouldQueue ? chat.isRunning && followUpBehavior === 'steer' ? 'Steer' : 'Queue' : undefined;
  const submitLabel = followUpAction ? followUpAction + ' message' : chat.isSending ? 'Starting response' : 'Send message';
  const dictationSubmitLabel = 'Transcribe and ' + (followUpAction?.toLowerCase() ?? 'send');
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

  async function addClipboardFiles(files: File[]) {
    const distinct = deduplicateClipboardImages(files);
    if (Array.isArray(distinct)) return addFiles(distinct);
    function countRead(change: 1 | -1) {
      setClipboardReads(current => {
        const next = new Map(current);
        const count = (next.get(draftKey) ?? 0) + change;
        if (count > 0) next.set(draftKey, count);
        else next.delete(draftKey);
        return next;
      });
    }
    countRead(1);
    try { return addFiles(await distinct); }
    finally { countRead(-1); }
  }

  function attachTransferredFiles(transfer: DataTransfer | null, source: 'clipboard' | 'drop') {
    if (!transfer) return false;
    const files = readTransferFiles(transfer);
    if (files.length) {
      if (source === 'clipboard') void addClipboardFiles(files);
      else void addFiles(files);
      return true;
    }
    if (!hasFileItems(transfer) && !hasLocalFileReference(transfer)) return false;
    notify(useNativeFilePicker ? 'The copied file is unavailable. Tap + to attach it.' : 'The copied file is unavailable. Use + → Upload files to attach it.', 'error');
    return true;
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

  function submit() {
    if (!canSubmit) return;
    if (dictationState?.phase === 'error') dictation.cancel();
    void submitMessage(draftRef.current);
  }

  async function submitMessage(sentDraft: string) {
    const sentRevision = revisionRef.current;
    const sentAttachments = attachmentDraftsRef.current.get(draftKey) ?? [];
    const uploads = sentAttachments.flatMap(attachment => attachment.upload ? [attachment.upload] : []);
    if (uploads.length !== sentAttachments.length) return;
    sentAttachments.forEach(attachment => { if (attachment.preview) submittedPreviewRevokesRef.current.set(attachment.preview, { canRevoke: false, hasUnmounted: false }); });
    draftRef.current = ''; setDraft('');
    updateAttachments(draftKey, () => []);
    input.current?.blur();
    const accepted = shouldQueue ? await chat.queue(sentDraft, uploads, chat.isRunning && followUpBehavior === 'steer') : await chat.send(sentDraft, uploads, modelSelection.current, runOptions);
    const sameDraft = draftKeyRef.current === draftKey;
    const shouldRestore = accepted === false && (runOptions?.mode !== 'incognito' || sameDraft && sentRevision === revisionRef.current);
    if (shouldRestore) {
      sentAttachments.forEach(attachment => { if (attachment.preview) submittedPreviewRevokesRef.current.delete(attachment.preview); });
      updateAttachments(draftKey, current => [...sentAttachments, ...current].slice(0, MAX_ATTACHMENTS));
      if (sentDraft) {
        const restore = (current: string) => current ? sentDraft + '\n\n' + current : sentDraft;
        if (sameDraft) draftRef.current = restore(draftRef.current);
        setDraft(restore);
      }
      return;
    }
    allowSubmittedPreviewRevokes(sentAttachments);
  }

  useLayoutEffect(() => {
    completeDictationRef.current = (text, target) => {
      if (target.draftKey !== draftKey || target.revision !== revision) return;
      const currentDraft = draftRef.current;
      const separator = currentDraft && !/\s$/.test(currentDraft) ? ' ' : '';
      const nextDraft = currentDraft + separator + text;
      if (target.send && canSendDictation && target.send.draft === currentDraft
        && target.send.attachments === attachmentDraftsRef.current.get(draftKey)) {
        void submitMessage(nextDraft);
        return;
      }
      draftRef.current = nextDraft;
      setDraft(nextDraft);
      if (target.send) notify('Dictation added to your draft for review.');
      if (!target.focusDraft && matchMedia('(pointer: coarse)').matches) return;
      requestAnimationFrame(() => {
        if (target.draftKey === draftKeyRef.current && target.revision === revisionRef.current
          && document.activeElement === document.body && !document.querySelector(OPEN_DIALOG_SELECTOR)) {
          input.current?.focus({ preventScroll: true });
          input.current?.setSelectionRange(nextDraft.length, nextDraft.length);
        }
      });
    };
  });

  function transcriptHandler(target: DictationTarget) {
    return (text: string) => completeDictationRef.current?.(text, target);
  }

  function startDictation(moveFocus = false) {
    void dictation.start(transcriptHandler({ draftKey, revision }));
    input.current?.blur();
    if (moveFocus) requestAnimationFrame(() => cancelDictationButton.current?.focus({ preventScroll: true }));
  }

  function cancelDictation(moveFocus = false) {
    dictation.cancel();
    if (moveFocus) requestAnimationFrame(() => micButton.current?.focus({ preventScroll: true }));
  }

  function openFilePicker() {
    fileInput.current?.click();
  }

  return <footer id="composer" {...stylex.props(styles.footer, !isMobileKeyboard && styles.narrowFooter, isExpanded && styles.expandedFooter, isMobileKeyboard && styles.keyboardFooter)} onFocusCapture={() => setFocus(true)} onBlurCapture={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocus(false); }}>
    <div {...stylex.props(styles.tools, isNewChat && styles.newChatTools, isMobileKeyboard && styles.keyboardTools)}>
      <div ref={activitySlotRef} {...stylex.props(styles.activitySlot)} />
      <span {...stylex.props(styles.tapTarget, isNewChat && styles.browserWhenComposerActive)}><motion.button type="button" aria-haspopup="dialog" aria-label="Open browser" {...stylex.props(styles.browser, ui.glass, isMobileKeyboard && styles.keyboardBrowser)} whileTap={shouldReduceMotion ? undefined : { scale: .96 }} onPointerDown={event => { if (event.pointerType === 'touch') { event.preventDefault(); onBrowser(); } }} onClick={onBrowser}><span {...stylex.props(styles.toolIcon)}><BrowserIcon size={17} /></span><span {...stylex.props(isMobileKeyboard && styles.keyboardBrowserLabel, isMobileKeyboard && textSize >= 175 && styles.largeBrowserLabel)}>Browser</span></motion.button><HapticTarget onTap={onBrowser} /></span>
      <ModelPicker selection={modelSelection} disabled={!chat.isReady || chat.isOpening || chat.isShowingCachedHistory || chat.isSending || !!chat.authError} isRunning={chat.isRunning} compact={isMobileKeyboard} />
    </div>
    <form {...stylex.props(styles.composer, ui.glass, isExpanded && styles.expandedComposer)} onSubmit={event => { event.preventDefault(); void submit(); }} onDragOver={event => event.preventDefault()} onDrop={event => { event.preventDefault(); attachTransferredFiles(event.dataTransfer, 'drop'); }}>
      <AnimatePresence initial={false} onExitComplete={flushPreviewRevokes}>
        {attachments.length > 0 && <motion.div key="attachments" {...stylex.props(styles.attachments)} initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 82 }} exit={{ opacity: 0, height: 0 }} transition={{ duration: .18 }}>
          <AnimatePresence initial={false} onExitComplete={flushPreviewRevokes}>{attachments.map(attachment => <AttachmentItem key={attachment.key} attachment={attachment} onPreviewUnmount={markSubmittedPreviewUnmounted} onRemove={() => { if (attachment.preview) pendingPreviewRevokesRef.current.push(attachment.preview); updateAttachments(draftKey, current => current.filter(item => item.key !== attachment.key)); }} />)}</AnimatePresence>
        </motion.div>}
      </AnimatePresence>
      {hasFailedUpload && <p role="status" {...stylex.props(styles.uploadWarning)}>Remove failed attachments before sending.</p>}
      {dictationState?.phase === 'error' && <div {...stylex.props(styles.dictationWarning)}><span id="dictation-error" role="alert">{dictationState.message}</span><IconButton label="Dismiss dictation error" onClick={() => dictation.cancel()}><X size={16} strokeWidth={ICON_STROKE} /></IconButton></div>}
      <div {...stylex.props(styles.inputActions, isDictating && styles.hiddenInputActions)}>
        <IconButton haptic={useNativeFilePicker ? openFilePicker : true} label={useNativeFilePicker ? 'Attach photos or files' : 'Add to message'}
          aria-haspopup={useNativeFilePicker ? undefined : 'dialog'} style={{ width: 36, height: 36 }} disabled={isInputDisabled} onClick={useNativeFilePicker ? openFilePicker : onOpenContext}>
          <Plus size={24} strokeWidth={ICON_STROKE} aria-hidden="true" />
        </IconButton>
        <input ref={fileInput} type="file" accept={ATTACHMENT_ACCEPT} multiple hidden={!useNativeFilePicker} tabIndex={-1} aria-hidden="true"
          {...stylex.props(useNativeFilePicker && styles.filePickerAnchor)}
          onChange={event => { void addFiles([...event.target.files || []]); event.target.value = ''; }} />
      </div>
      <textarea ref={input} id="draft" aria-label="Message" placeholder={chat.authError ? 'Connect in Settings' : chat.isRunning ? 'Follow up' : 'Message'} rows={1} value={draft} disabled={isInputDisabled} {...stylex.props(styles.input, isExpanded && styles.expandedInput, isDictating && styles.dictationDraft, isDictating && !draft && styles.hiddenDraft)} onChange={event => { draftRef.current = event.target.value; setDraft(event.target.value); }} onPaste={event => { if (attachTransferredFiles(event.clipboardData, 'clipboard')) event.preventDefault(); }} onKeyDown={event => { if (event.key === 'Enter' && !isDictating && !event.shiftKey && !event.nativeEvent.isComposing && matchMedia('(pointer: fine)').matches) { event.preventDefault(); submit(); } }} />
      {isDictating ? <div role="group" aria-label="Voice dictation" {...stylex.props(styles.dictationRow)}>
        <IconButton haptic={cancelDictation} ref={cancelDictationButton} label="Cancel dictation" style={{ width: 38, height: 38 }} onClick={event => cancelDictation(event.detail === 0)}><X size={20} strokeWidth={ICON_STROKE} aria-hidden="true" /></IconButton>
        {dictationState.phase === 'recording' ? <>
          <RecordingMeter startedAt={dictationState.startedAt} analyser={dictationState.analyser} />
          <IconButton haptic={() => dictation.stop()} label="Stop recording" title="Stop recording and add to draft" style={{ width: 38, height: 38 }}
            onClick={event => dictation.stop(transcriptHandler({ draftKey, revision, focusDraft: event.detail === 0 }))}>
            <Square size={13} fill="currentColor" aria-hidden="true" />
          </IconButton>
          <HapticPress rounded disabled={!canSendDictation}><motion.button type="button" aria-label={dictationSubmitLabel} title={dictationSubmitLabel} disabled={!canSendDictation} {...stylex.props(styles.send)} whileTap={shouldReduceMotion ? undefined : { scale: .88 }} onClick={() => dictation.stop(transcriptHandler({ draftKey, revision, send: { draft: draftRef.current, attachments: attachmentDraftsRef.current.get(draftKey) } }))}><ArrowUp size={22} strokeWidth={2.2} aria-hidden="true" /></motion.button></HapticPress>
        </> : <span role="status" {...stylex.props(styles.dictationStatus)}>
          <LoaderCircle size={15} strokeWidth={ICON_STROKE} aria-hidden="true" {...stylex.props(styles.dictationSpinner)} />
          {dictationState.phase === 'starting' ? 'Opening mic…' : 'Transcribing…'}
        </span>}
      </div> : <div {...stylex.props(styles.submitActions)}>
        {dictation.isAvailable && <IconButton haptic={startDictation} ref={micButton} label="Start dictation" aria-describedby={dictationState?.phase === 'error' ? 'dictation-error' : undefined} style={{ width: 38, height: 38 }} onClick={event => startDictation(event.detail === 0)}><Mic size={21} strokeWidth={ICON_STROKE} aria-hidden="true" /></IconButton>}
        {chat.isRunning && !hasInput
        ? <HapticPress key="stop" rounded disabled={chat.isStopping}><motion.button type="button" aria-label={chat.isStopping ? 'Stopping response' : 'Stop response'} title="Stop response" disabled={chat.isStopping} aria-busy={chat.isStopping} whileTap={shouldReduceMotion ? undefined : { scale: .88 }} {...stylex.props(styles.stop)} onPointerDown={event => { isTouchSubmissionRef.current = false; if (event.pointerType === 'touch') event.preventDefault(); }} onClick={event => { if (event.detail === 0 || !isTouchSubmissionRef.current) void chat.abort(); }}><Square size={13} fill="currentColor" /></motion.button></HapticPress>
        : <span key="send" {...stylex.props(styles.tapTarget)}>
          <motion.button type="submit" id="send" aria-label={submitLabel} title={submitLabel} disabled={!canSubmit} whileTap={shouldReduceMotion ? undefined : { scale: .88 }} {...stylex.props(styles.send, followUpAction && styles.followUpSend)} onPointerDown={event => { isTouchSubmissionRef.current = event.pointerType === 'touch'; if (isTouchSubmissionRef.current) { event.preventDefault(); submit(); } }} onClick={event => { if (isTouchSubmissionRef.current && event.detail > 0) event.preventDefault(); }}>{followUpAction}<ArrowUp size={followUpAction ? 16 : 22} strokeWidth={2.2} aria-hidden="true" /></motion.button>
          {canSubmit && !chat.isSending && <HapticTarget rounded={!followUpAction} onTap={() => {
            isTouchSubmissionRef.current = true;
            submit();
          }} />}
        </span>}</div>}
      <input ref={element => { folderInput.current = element; element?.setAttribute('webkitdirectory', ''); }} type="file" multiple hidden onChange={event => { void addFiles([...event.target.files || []]); event.target.value = ''; }} />
    </form>
    <AnimatePresence>{isAddingContext && <Suspense key="context" fallback={<Sheet title="Add to message" onClose={onCloseContext} isWide><p role="status">Loading attachment options…</p></Sheet>}>
      <ContextPicker request={chat.request} sessionId={chat.sessionId} onSelect={addContext} onChooseFiles={openFilePicker} onChooseFolder={() => folderInput.current?.click()} onClose={onCloseContext} />
    </Suspense>}</AnimatePresence>
  </footer>;
}

function RecordingMeter({ startedAt, analyser }: { startedAt: number; analyser?: AnalyserNode }) {
  const [seconds, setSeconds] = useState(0);
  const [levels, setLevels] = useState<number[]>(() => Array.from({ length: METER_BARS }, () => .12));
  useEffect(() => {
    const samples = analyser ? new Uint8Array(analyser.fftSize) : undefined;
    const timer = window.setInterval(() => {
      setSeconds(Math.floor((performance.now() - startedAt) / 1_000));
      if (!analyser || !samples) return;
      analyser.getByteTimeDomainData(samples);
      const sumSquares = samples.reduce((sum, sample) => sum + ((sample - 128) / 128) ** 2, 0);
      const level = Math.min(1, .12 + 4 * Math.sqrt(sumSquares / samples.length));
      setLevels(previous => [...previous.slice(1), level]);
    }, analyser ? 80 : 250);
    return () => window.clearInterval(timer);
  }, [analyser, startedAt]);
  const duration = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  return <>
    <span {...stylex.props(styles.recordingDot)} role="img" aria-label="Recording" />
    <time role="timer" aria-label="Recording duration" dateTime={`PT${seconds}S`} {...stylex.props(styles.dictationTimer)}>{duration}</time>
    <span {...stylex.props(styles.waveform)} aria-hidden="true">{levels.map((level, index) => <span key={index} {...stylex.props(styles.waveformBar)} style={{ transform: `scaleY(${level})` }} />)}</span>
  </>;
}

function AttachmentItem({ attachment, onPreviewUnmount, onRemove }: { attachment: Attachment; onPreviewUnmount: (preview: string) => void; onRemove: () => void }) {
  useEffect(() => () => { if (attachment.preview) onPreviewUnmount(attachment.preview); }, [attachment.preview, onPreviewUnmount]);
  const FileIcon = attachment.mime.startsWith('audio/') ? FileAudio : attachment.mime.startsWith('video/') ? FileVideo : FileText;
  return <motion.div layout {...stylex.props(styles.attachment)} initial={{ opacity: 0, scale: .86, y: 8 }} animate={{ opacity: 1, scale: 1, y: 0 }} exit={{ opacity: 0, scale: .84, y: -6 }} transition={{ duration: .18, ease: [0.22, 1, 0.36, 1] }}>
    {attachment.preview ? <img src={attachment.preview} alt={attachment.name} {...stylex.props(styles.thumbnail)} /> : <div {...stylex.props(styles.fileAttachment)}><FileIcon size={25} aria-hidden="true" /><span {...stylex.props(styles.fileName)}>{attachment.name}</span></div>}
    {!attachment.upload && <span role="status" aria-label={attachment.name + (attachment.hasError ? ' failed to upload' : ' uploading')} {...stylex.props(styles.uploadState)}>{attachment.hasError ? 'Failed' : 'Uploading…'}</span>}
    <motion.button type="button" {...stylex.props(styles.remove)} whileTap={{ scale: .86 }} aria-label={'Remove ' + attachment.name} onMouseDown={event => {
      // Keep the composer from moving when releasing a pressed attachment button.
      if (event.button === 0 && document.activeElement?.id === 'draft') event.preventDefault();
    }} onClick={onRemove}><X size={14} strokeWidth={2} /></motion.button>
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
  footer: { flexShrink: 0, width: '100%', padding: '6px max(32px, env(safe-area-inset-right)) var(--composer-bottom-padding, max(18px, env(safe-area-inset-bottom))) max(32px, env(safe-area-inset-left))' },
  narrowFooter: { '@media (max-width: 375px)': { paddingLeft: 20, paddingRight: 20 } },
  expandedFooter: { paddingLeft: 'max(16px, env(safe-area-inset-left))', paddingRight: 'max(16px, env(safe-area-inset-right))' },
  keyboardFooter: { paddingTop: 3, paddingLeft: 'max(12px, env(safe-area-inset-left))', paddingRight: 'max(12px, env(safe-area-inset-right))' },
  tools: { display: 'var(--composer-tools-display, none)', alignItems: 'center', justifyContent: 'center', gap: 8, marginBottom: 10, minWidth: 0, pointerEvents: 'auto' },
  newChatTools: { display: 'flex' },
  keyboardTools: { display: 'flex', gap: 6, width: 'fit-content', maxWidth: '100%', marginInline: 'auto', marginBottom: 5 },
  activitySlot: { display: { default: 'flex', ':empty': 'none' }, flexShrink: 0 },
  browserWhenComposerActive: { display: 'var(--composer-tools-display, none)' },
  composer: { display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr) auto', alignItems: 'center', width: '100%', maxWidth: 736, margin: '0 auto', borderRadius: 30, padding: '2px 4px', minWidth: 0, pointerEvents: 'auto' },
  expandedComposer: { borderRadius: 28, padding: 8 },
  input: { display: 'block', width: '100%', resize: 'none', borderWidth: 0, backgroundColor: 'transparent', color: tokens.text, fontSize: '1rem', lineHeight: 1.5, minHeight: COMPACT_DRAFT_HEIGHT, maxHeight: MAX_DRAFT_HEIGHT, overflowY: 'auto', overflowWrap: 'anywhere', padding: '2px 4px', '::placeholder': { color: tokens.muted } },
  expandedInput: { order: -1, gridColumn: '1 / -1', minHeight: 44, padding: '8px 10px 12px' },
  browser: { display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6, minHeight: 32, padding: '0 10px', borderRadius: 24, color: tokens.text, fontSize: '.6875rem', fontWeight: 500, pointerEvents: 'auto' },
  keyboardBrowser: { minHeight: 34, paddingInline: 9, maxWidth: 'min(120px, 23vw)' },
  keyboardBrowserLabel: { display: { default: 'block', '@media (max-width: 350px)': 'none' }, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  largeBrowserLabel: { display: { default: 'block', '@media (max-width: 420px)': 'none' } },
  toolIcon: { flexShrink: 0, display: 'flex' },
  inputActions: { position: 'relative', display: 'flex', alignItems: 'center', gap: 0 },
  hiddenInputActions: { display: 'none' },
  // Give WebKit the Plus button's bounds when it places the native menu.
  filePickerAnchor: { position: 'absolute', inset: 0, width: '100%', height: '100%', padding: 0, opacity: 0, pointerEvents: 'none' },
  submitActions: { display: 'flex', gridColumn: 3, alignItems: 'center', gap: 4, minWidth: 0 },
  dictationRow: { gridColumn: '1 / -1', display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, minHeight: 38 },
  dictationDraft: { order: -1, gridColumn: '1 / -1', padding: '6px 10px 4px' },
  hiddenDraft: { display: { default: 'none', ':focus': 'block' } },
  recordingDot: { flexShrink: 0, width: 7, height: 7, borderRadius: '50%', backgroundColor: tokens.danger },
  dictationTimer: { flexShrink: 0, minWidth: '4ch', color: tokens.text, fontSize: '.8125rem', fontVariantNumeric: 'tabular-nums' },
  waveform: { flex: 1, minWidth: 0, height: 24, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 'clamp(1px, .35vw, 3px)', overflow: 'hidden', marginInline: 6, color: tokens.muted },
  waveformBar: { flex: '1 1 0', maxWidth: 3, height: 22, borderRadius: 3, backgroundColor: 'currentColor' },
  dictationStatus: { flex: 1, minWidth: 0, marginInlineEnd: 44, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, color: tokens.text, fontSize: '.8125rem' },
  dictationSpinner: {
    flexShrink: 0, color: tokens.muted,
    animationName: { default: stylex.keyframes({ to: { transform: 'rotate(360deg)' } }), '@media (prefers-reduced-motion: reduce)': 'none' },
    animationDuration: '850ms', animationTimingFunction: 'linear', animationIterationCount: 'infinite',
  },
  dictationWarning: { order: -1, display: 'flex', gridColumn: '1 / -1', alignItems: 'center', justifyContent: 'space-between', paddingLeft: 10, gap: 6, color: tokens.danger, fontSize: '.8125rem', overflowWrap: 'anywhere' },
  stop: { width: 38, height: 38, borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderStyle: 'solid', borderColor: tokens.primary, backgroundColor: tokens.primary, color: tokens.primaryForeground, flexShrink: 0 },
  tapTarget: { position: 'relative', display: 'flex', flexShrink: 0 },
  send: { width: 38, height: 38, borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center', borderWidth: 0, backgroundColor: tokens.primary, color: tokens.primaryForeground, flexShrink: 0 },
  followUpSend: { width: 'auto', minWidth: 68, padding: '0 10px', borderRadius: 20, gap: 4, fontSize: '.8125rem', fontWeight: 650 },
  attachments: { order: -2, gridColumn: '1 / -1', display: 'flex', gap: 10, overflowX: 'auto', padding: '0 10px 10px', maxWidth: '100%', minWidth: 0 },
  attachment: { position: 'relative', width: 72, height: 72, flexShrink: 0 },
  thumbnail: { width: '100%', height: '100%', objectFit: 'cover', borderRadius: 14 },
  fileAttachment: { display: 'flex', width: '100%', height: '100%', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 4, padding: 6, borderRadius: 14, backgroundColor: tokens.surface, color: tokens.muted, borderWidth: 1, borderStyle: 'solid', borderColor: tokens.border },
  fileName: { width: '100%', overflow: 'hidden', color: tokens.text, fontSize: '.625rem', lineHeight: 1.2, textAlign: 'center', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  remove: { position: 'absolute', right: -4, top: -4, width: 28, height: 28, borderRadius: '50%', color: tokens.canvas, backgroundColor: tokens.text, borderWidth: 2, borderStyle: 'solid', borderColor: tokens.surface, display: 'flex', alignItems: 'center', justifyContent: 'center' },
  uploadWarning: { order: -1, gridColumn: '1 / -1', margin: '0 10px 4px', color: tokens.danger, fontSize: '.8125rem', overflowWrap: 'anywhere' },
  uploadState: { position: 'absolute', left: 0, bottom: 0, width: '100%', borderRadius: '0 0 14px 14px', padding: 5, backgroundColor: 'rgb(0 0 0 / .6)', color: tokens.mediaWhite, fontSize: '0.625rem', textAlign: 'center' },
});
