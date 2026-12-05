import { useEffect, useRef, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { Pause, Play } from 'lucide-react';
import { Button } from './Button';
import { DialogActions } from './Dialog';
import { tokens } from './tokens.stylex';

export type MediaFormat = 'mp3' | 'mp4';
export type DownloadFormat = MediaFormat | 'pdf';

const DOWNLOAD_MIME: Record<DownloadFormat, string> = {
  mp3: 'audio/mpeg',
  mp4: 'video/mp4',
  pdf: 'application/pdf',
};

export function getMediaFormat(path: string): MediaFormat | undefined {
  const extension = path.split(/[?#]/, 1)[0].match(/\.(mp3|mp4)$/i)?.[1].toLowerCase();
  return extension === 'mp3' || extension === 'mp4' ? extension : undefined;
}

export function canShareDownloads() {
  return 'standalone' in navigator && navigator.standalone === true && typeof navigator.share === 'function';
}

export function FileDownload({ href, format }: { href: string; format: DownloadFormat }) {
  const label = format.toUpperCase();
  if (canShareDownloads()) {
    return <SaveFile href={href} format={format} />;
  }
  return <DialogActions><a href={href} download target="_blank" rel="noopener">Download {label}</a></DialogActions>;
}

function SaveFile({ href, format }: { href: string; format: DownloadFormat }) {
  const label = format.toUpperCase();
  const pending = useRef<AbortController>(null);
  const [preparing, setPreparing] = useState(false);
  const [file, setFile] = useState<File>();
  const [error, setError] = useState('');
  useEffect(() => {
    if (format === 'pdf') void prepare();
    return () => {
      pending.current?.abort();
      pending.current = null;
    };
  }, [href, format]);

  async function prepare() {
    if (pending.current) return;
    const request = new AbortController();
    pending.current = request;
    setPreparing(true);
    setError('');
    try {
      const response = await fetch(href, { signal: request.signal });
      if (!response.ok || response.redirected) throw new Error();
      const bytes = await response.blob();
      if (!bytes.size || bytes.type.startsWith('text/') || (format === 'pdf' && bytes.type !== DOWNLOAD_MIME.pdf)) throw new Error();
      const pathName = href.split(/[?#]/, 1)[0].split('/').at(-1) || `attachment.${format}`;
      let name = pathName;
      try { name = decodeURIComponent(pathName); } catch { /* Keep the original filename. */ }
      if (!request.signal.aborted) setFile(new File([bytes], name, { type: DOWNLOAD_MIME[format] }));
    } catch {
      if (!request.signal.aborted) setError('Could not download the file. Try again.');
    } finally {
      if (pending.current === request) {
        pending.current = null;
        setPreparing(false);
      }
    }
  }

  async function save() {
    if (!file) return;
    setError('');
    try { await navigator.share({ files: [file] }); }
    catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) setError('Could not open the save menu. Try again.');
    }
  }

  return <>
    <DialogActions>
      <Button onClick={file ? save : prepare} disabled={preparing} aria-busy={preparing}>
        {file ? `Save ${label}` : preparing ? `Preparing ${label}…` : `Download ${label}`}
      </Button>
    </DialogActions>
    {error && <p role="status" {...stylex.props(styles.downloadError)}>{error}</p>}
  </>;
}

export function MediaPlayer({ src, title, format, inlineOnly = false }: { src: string; title: string; format: MediaFormat; inlineOnly?: boolean }) {
  const [hasError, setError] = useState(false);
  const isVideo = format === 'mp4';
  if (isVideo && inlineOnly) return <InlineVideo key={src} src={src} title={title} />;
  return <>
    {isVideo
      ? <video aria-label={title} controls playsInline preload="metadata" src={src} onError={() => setError(true)} {...stylex.props(styles.media, styles.video)} />
      : <audio aria-label={title} controls preload="metadata" src={src} onError={() => setError(true)} {...stylex.props(styles.media)} />}
    {hasError && <p role="status">Could not play this {isVideo ? 'video' : 'audio'} here. You can download the file.</p>}
  </>;
}

function InlineVideo({ src, title }: { src: string; title: string }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  const [hasError, setError] = useState(false);
  const [duration, setDuration] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);

  function togglePlayback() {
    const video = videoRef.current;
    if (!video) return;
    if (!video.paused) {
      video.pause();
      return;
    }
    setError(false);
    void video.play().catch(() => setError(true));
  }

  return <>
    <div {...stylex.props(styles.frame)}>
      <video ref={videoRef} aria-label={title} playsInline preload="metadata" src={src}
        onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)}
        onError={() => { setPlaying(false); setError(true); }}
        onDurationChange={event => setDuration(Number.isFinite(event.currentTarget.duration) ? event.currentTarget.duration : 0)}
        onTimeUpdate={event => setCurrentTime(event.currentTarget.currentTime)}
        {...stylex.props(styles.media, styles.video, styles.inlineVideo)} />
      <button type="button" aria-label={playing ? 'Pause video' : 'Play video'} onClick={togglePlayback} {...stylex.props(styles.playback, playing && styles.playing)}>
        <span {...stylex.props(styles.playIcon)}>{playing ? <Pause size={24} aria-hidden="true" /> : <Play size={24} aria-hidden="true" />}</span>
      </button>
    </div>
    <div {...stylex.props(styles.timeline)}>
      <input type="range" aria-label="Video position" aria-valuetext={`${formatTime(currentTime)} of ${formatTime(duration)}`}
        min={0} max={duration} step={0.01} value={Math.min(currentTime, duration)} disabled={!duration || hasError}
        onChange={event => {
          const video = videoRef.current;
          if (!video) return;
          video.currentTime = event.currentTarget.valueAsNumber;
          setCurrentTime(video.currentTime);
        }} {...stylex.props(styles.seek)} />
      <span aria-hidden="true" {...stylex.props(styles.time)}>{formatTime(currentTime)} / {formatTime(duration)}</span>
    </div>
    {hasError && <p role="status">Could not play this video here. You can download the file.</p>}
  </>;
}

function formatTime(seconds: number) {
  const wholeSeconds = Math.floor(seconds);
  return `${Math.floor(wholeSeconds / 60)}:${String(wholeSeconds % 60).padStart(2, '0')}`;
}

const styles = stylex.create({
  media: { display: 'block', width: '100%' },
  video: { maxHeight: '55dvh', backgroundColor: '#000', borderRadius: 10 },
  frame: { position: 'relative' },
  inlineVideo: { pointerEvents: 'none', aspectRatio: '16 / 9', objectFit: 'contain' },
  playback: { position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', padding: 0, borderWidth: 0, borderRadius: 10, backgroundColor: 'transparent', color: '#fff', cursor: 'pointer', outline: { default: null, ':focus-visible': `2px solid ${tokens.primary}` } },
  playing: { placeItems: 'end start', padding: 8 },
  playIcon: { display: 'grid', placeItems: 'center', width: 48, height: 48, borderRadius: '50%', backgroundColor: 'rgb(0 0 0 / .65)' },
  timeline: { display: 'flex', alignItems: 'center', gap: 12, marginTop: 8 },
  seek: { flex: 1, minWidth: 0, height: 28, margin: 0, appearance: 'auto', WebkitAppearance: 'auto', backgroundColor: 'transparent', accentColor: tokens.primary, cursor: 'pointer', outline: { default: null, ':focus-visible': `2px solid ${tokens.primary}` } },
  time: { color: tokens.muted, fontSize: '.8125rem', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' },
  downloadError: { color: tokens.danger, margin: '8px 0 0', fontSize: '.875rem' },
});
