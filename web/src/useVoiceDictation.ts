import { isRecord } from "./responses"
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { UseChat } from './types';

const MAX_RECORDING_MS = 10 * 60_000;
const MAX_RECORDING_BYTES = 24 * 1024 * 1024;
// Allow the server's upload, conversion, and inference timeouts to elapse.
const TRANSCRIPTION_TIMEOUT_MS = 5 * 60_000;
const MIME_TYPES = ['audio/webm;codecs=opus', 'audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/ogg'];
const INTERRUPTED = 'Recording was interrupted. Try again.';
const DICTATION_ERRORS: Partial<Record<number, string>> = {
  400: 'No audio was received. Try recording again.',
  408: 'Uploading the recording took too long. Try a shorter recording.',
  413: 'The recording exceeds the dictation limit. Try a shorter recording.',
  415: 'Relay could not read that recording. Try recording again.',
  429: 'Whisper is already transcribing. Try again shortly.',
  503: 'Whisper is unavailable on the Mac. Try again shortly.',
  504: 'Transcription timed out. Try a shorter recording.',
};

type TranscriptHandler = (text: string) => void;
export type DictationState = { phase: 'starting' | 'transcribing' }
  | { phase: 'recording'; startedAt: number; analyser?: AnalyserNode }
  | { phase: 'error'; message: string };
type Capture = {
  phase: 'starting' | 'recording' | 'transcribing';
  controller: AbortController;
  onTranscript: TranscriptHandler;
  chunks: Blob[];
  size: number;
  stream?: MediaStream;
  recorder?: MediaRecorder;
  audio?: AudioContext;
  timer?: number;
  wakeLock?: WakeLockSentinel;
};

export function useVoiceDictation(request: UseChat['request'], isConnected: boolean, isOpening: boolean, draftKey: string, revision: number) {
  const [isSupported] = useState(() => typeof MediaRecorder !== 'undefined' && typeof navigator.mediaDevices?.getUserMedia === 'function');
  const [isAvailable, setAvailable] = useState(false);
  const [state, setState] = useState<DictationState>();
  const active = useRef<Capture | undefined>(undefined);

  useEffect(() => {
    if (!isSupported || !isConnected) return;
    const controller = new AbortController();
    async function checkAvailability() {
      try {
        const response = await request('/api/transcribe', { cache: 'no-store', signal: controller.signal });
        const value: unknown = await response.json();
        if (!controller.signal.aborted) setAvailable(isRecord(value) && value.available === true);
      } catch {
        if (!controller.signal.aborted) setAvailable(false);
      }
    }
    const idleId = window.requestIdleCallback?.(() => void checkAvailability(), { timeout: 1_000 });
    const fallbackId = idleId === undefined ? window.setTimeout(checkAvailability, 0) : undefined;
    function checkOnReturn() { if (!document.hidden) void checkAvailability(); }
    document.addEventListener('visibilitychange', checkOnReturn, { signal: controller.signal });
    window.addEventListener('online', checkAvailability, { signal: controller.signal });
    return () => {
      controller.abort();
      if (idleId !== undefined) window.cancelIdleCallback?.(idleId);
      window.clearTimeout(fallbackId);
    };
  }, [isSupported, isConnected, request]);

  useLayoutEffect(() => {
    setState(undefined);
    return () => {
      if (active.current) releaseCapture(active.current);
      active.current = undefined;
    };
  }, [draftKey, revision, isConnected, isOpening]);

  function clear(capture: Capture, next?: DictationState) {
    if (active.current !== capture) return;
    active.current = undefined;
    releaseCapture(capture);
    setState(next);
  }

  function fail(capture: Capture, message: string) { clear(capture, { phase: 'error', message }); }

  function cancel() {
    if (active.current) clear(active.current);
    else setState(undefined);
  }

  async function start(onTranscript: TranscriptHandler) {
    if (!isAvailable || !isConnected || isOpening || active.current) return;
    const capture: Capture = { phase: 'starting', controller: new AbortController(), onTranscript, chunks: [], size: 0 };
    active.current = capture;
    setState({ phase: 'starting' });
    const { signal } = capture.controller;
    const interrupt = () => fail(capture, INTERRUPTED);
    window.addEventListener('pagehide', interrupt, { signal });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && capture.phase === 'recording') interrupt();
    }, { signal });

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (active.current !== capture) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }
      capture.stream = stream;
      if (document.hidden) return interrupt();
      const mimeType = MIME_TYPES.find(type => MediaRecorder.isTypeSupported?.(type));
      const recorder = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 64_000 });
      capture.recorder = recorder;
      recorder.ondataavailable = event => {
        if (active.current !== capture || !event.data.size) return;
        capture.size += event.data.size;
        if (capture.size > MAX_RECORDING_BYTES) return fail(capture, 'Recording is too large. Try a shorter recording.');
        capture.chunks.push(event.data);
      };
      recorder.onerror = interrupt;
      recorder.onstop = () => {
        if (active.current !== capture) return;
        if (capture.phase !== 'transcribing') return interrupt();
        const type = capture.chunks.find(chunk => chunk.type)?.type || recorder.mimeType;
        const audio = new Blob(capture.chunks, { type });
        capture.chunks.length = 0;
        releaseRecording(capture);
        void transcribe(capture, audio);
      };
      stream.getAudioTracks().forEach(track => track.addEventListener('ended', () => {
        if (capture.phase === 'recording') interrupt();
      }, { signal }));

      recorder.start(1_000);
      const startedAt = performance.now();
      capture.phase = 'recording';
      capture.timer = window.setTimeout(() => finish(capture), MAX_RECORDING_MS);
      setState({ phase: 'recording', startedAt });
      void keepScreenAwake(capture);
      // Let the recorder and controls start before setting up the optional waveform.
      window.setTimeout(() => {
        if (active.current !== capture || capture.phase !== 'recording') return;
        const analyser = createAnalyser(capture, stream);
        if (analyser) setState({ phase: 'recording', startedAt, analyser });
      }, 100);
    } catch (error) {
      const name = error instanceof Error ? error.name : '';
      const message = name === 'NotAllowedError' || name === 'SecurityError' ? 'Allow microphone access to dictate a message.'
        : name === 'NotFoundError' ? 'No microphone was found.' : 'Could not start recording. Check your microphone and try again.';
      fail(capture, message);
    }
  }

  function finish(capture: Capture, onTranscript?: TranscriptHandler) {
    if (active.current !== capture || capture.phase !== 'recording' || !capture.recorder) return;
    if (onTranscript) capture.onTranscript = onTranscript;
    capture.phase = 'transcribing';
    setState({ phase: 'transcribing' });
    window.clearTimeout(capture.timer);
    capture.timer = window.setTimeout(() => fail(capture, INTERRUPTED), 3_000);
    try { capture.recorder.stop(); }
    catch { fail(capture, INTERRUPTED); }
  }

  async function transcribe(capture: Capture, audio: Blob) {
    if (!audio.size) return fail(capture, 'No audio was recorded. Try again.');
    capture.timer = window.setTimeout(() => fail(capture, 'Transcription timed out. Try again.'), TRANSCRIPTION_TIMEOUT_MS);
    let text: string;
    try {
      const response = await request('/api/transcribe', { method: 'POST', body: audio, signal: capture.controller.signal });
      const value: unknown = await response.json();
      text = isRecord(value) && typeof value.text === 'string' ? value.text.trim() : '';
    } catch (error) {
      const status = error instanceof Error && 'status' in error && typeof error.status === 'number' ? error.status : 0;
      fail(capture, DICTATION_ERRORS[status] ?? (error instanceof TypeError
        ? 'Could not reach Relay. Check your connection and try again.'
        : 'Could not transcribe the recording. Try again.'));
      return;
    }
    if (active.current !== capture) return;
    if (!text) return fail(capture, 'No speech detected. Try recording again.');
    clear(capture);
    capture.onTranscript(text);
  }

  return {
    isAvailable: isAvailable && isConnected && !isOpening,
    state, start, cancel,
    stop(onTranscript?: TranscriptHandler) { if (active.current) finish(active.current, onTranscript); },
  };
}

function createAnalyser(capture: Capture, stream: MediaStream) {
  try {
    const audio = new AudioContext();
    capture.audio = audio;
    const analyser = audio.createAnalyser();
    analyser.fftSize = 256;
    audio.createMediaStreamSource(stream).connect(analyser);
    void audio.resume().catch(() => {});
    return analyser;
  } catch { return undefined; }
}

async function keepScreenAwake(capture: Capture) {
  try {
    const lock = await navigator.wakeLock?.request('screen');
    if (!lock) return;
    if (capture.phase === 'recording' && !capture.controller.signal.aborted) capture.wakeLock = lock;
    else await lock.release();
  } catch { /* Recording can continue when the browser denies a screen wake lock. */ }
}

function releaseRecording(capture: Capture) {
  window.clearTimeout(capture.timer);
  void capture.wakeLock?.release().catch(() => {});
  capture.wakeLock = undefined;
  const recorder = capture.recorder;
  if (recorder) {
    recorder.ondataavailable = null;
    recorder.onerror = null;
    recorder.onstop = null;
    if (recorder.state !== 'inactive') {
      try { recorder.stop(); } catch { /* The device may already have disconnected. */ }
    }
  }
  capture.recorder = undefined;
  capture.stream?.getTracks().forEach(track => track.stop());
  capture.stream = undefined;
  if (capture.audio) void capture.audio.close().catch(() => {});
  capture.audio = undefined;
}

function releaseCapture(capture: Capture) {
  capture.controller.abort();
  releaseRecording(capture);
  capture.chunks.length = 0;
}
