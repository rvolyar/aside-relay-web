import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import { ChevronLeft, ChevronRight, Minus, Plus, X } from 'lucide-react';
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import { Button } from './Button';
import { canShareDownloads } from './MediaPlayer';
import { tokens } from './tokens.stylex';
import { IconButton, Sheet } from './ui';

const PDF_MIME = 'application/pdf';
const ZOOM_LEVELS = [1, 1.5, 2, 3];
const MAX_CANVAS_PIXELS = 8_000_000;
const MAX_CANVAS_EDGE = 4096;

type PreviewState = { status: 'loading' }
  | { status: 'ready'; pdf: PDFDocumentProxy; file: File }
  | { status: 'error'; file?: File };

export function PdfPreview({ href, title, onClose }: { href: string; title: string; onClose: () => void }) {
  const [state, setState] = useState<PreviewState>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [page, setPage] = useState(1);
  const [zoomIndex, setZoomIndex] = useState(0);
  const [saveError, setSaveError] = useState(false);
  const viewRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    let loadingTask: PDFDocumentLoadingTask | undefined;
    let file: File | undefined;
    async function open() {
      try {
        const url = new URL(href, location.origin);
        const [response, pdfjs] = await Promise.all([
          fetch(url, { signal: controller.signal, mode: 'same-origin', redirect: 'error', cache: 'no-store' }),
          import('pdfjs-dist/legacy/build/pdf.mjs').catch(() => undefined),
        ]);
        if (!response.ok) throw new Error('PDF unavailable');
        const bytes = await response.blob();
        const signature = await bytes.slice(0, 1024).text();
        if (!signature.includes('%PDF-') || bytes.type !== PDF_MIME) throw new Error('Invalid PDF');
        let name = url.pathname.split('/').at(-1) || 'document.pdf';
        try { name = decodeURIComponent(name); } catch { /* Keep the original filename. */ }
        file = new File([bytes], name, { type: PDF_MIME });
        if (!pdfjs) throw new Error('PDF viewer unavailable');
        const data = await bytes.arrayBuffer();
        if (controller.signal.aborted) return;
        pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
        const assets = `/assets/pdfjs-${pdfjs.version}/`;
        loadingTask = pdfjs.getDocument({
          data, cMapUrl: assets + 'cmaps/', cMapPacked: true, standardFontDataUrl: assets + 'standard_fonts/',
          wasmUrl: assets + 'wasm/', iccUrl: assets + 'iccs/',
        });
        const pdf = await loadingTask.promise;
        if (controller.signal.aborted) return;
        const requestedPage = Number(new URLSearchParams(url.hash.slice(1)).get('page')) || 1;
        setPage(Math.max(1, Math.min(pdf.numPages, Math.trunc(requestedPage))));
        setState({ status: 'ready', pdf, file });
      } catch {
        if (!controller.signal.aborted) setState({ status: 'error', file });
      }
    }
    void open();
    return () => {
      controller.abort();
      void loadingTask?.destroy().catch(() => {});
    };
  }, [href, attempt]);

  function retry() {
    setState({ status: 'loading' });
    setSaveError(false);
    setAttempt(current => current + 1);
  }

  function turn(delta: number) {
    viewRef.current?.scrollTo(0, 0);
    setPage(current => current + delta);
  }

  async function save() {
    if (state.status === 'loading' || !state.file) return;
    const file = state.file;
    setSaveError(false);
    try {
      if (canShareDownloads() && (!navigator.canShare || navigator.canShare({ files: [file] }))) {
        await navigator.share({ files: [file] });
        return;
      }
      const href = URL.createObjectURL(file);
      const link = document.createElement('a');
      link.href = href;
      link.download = file.name;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(href), 1000);
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) setSaveError(true);
    }
  }

  return <Sheet title={title} isFullScreen onClose={onClose}>
    <section {...stylex.props(styles.viewer)}>
      <header {...stylex.props(styles.header)}>
        <h2 title={title} {...stylex.props(styles.title)}>{title}</h2>
        <Button size="compact" disabled={state.status === 'loading' || !state.file} onClick={() => void save()}>Save PDF</Button>
        <IconButton label="Close" onClick={onClose}><X size={22} aria-hidden="true" /></IconButton>
      </header>
      {saveError && <p role="status" {...stylex.props(styles.feedback)}>Could not open the save menu. Try again.</p>}
      {state.status === 'ready' && <div {...stylex.props(styles.toolbar)}>
        <div role="group" aria-label="PDF pages" {...stylex.props(styles.controls)}>
          <IconButton label="Previous page" disabled={page <= 1} onClick={() => turn(-1)}><ChevronLeft size={21} aria-hidden="true" /></IconButton>
          <span role="status" {...stylex.props(styles.count)}>Page {page} of {state.pdf.numPages}</span>
          <IconButton label="Next page" disabled={page >= state.pdf.numPages} onClick={() => turn(1)}><ChevronRight size={21} aria-hidden="true" /></IconButton>
        </div>
        <div role="group" aria-label="PDF zoom" {...stylex.props(styles.controls)}>
          <IconButton label="Zoom out" disabled={zoomIndex === 0} onClick={() => setZoomIndex(current => current - 1)}><Minus size={19} aria-hidden="true" /></IconButton>
          <IconButton label="Zoom in" disabled={zoomIndex === ZOOM_LEVELS.length - 1} onClick={() => setZoomIndex(current => current + 1)}><Plus size={19} aria-hidden="true" /></IconButton>
        </div>
      </div>}
      <div ref={viewRef} role="region" aria-label="PDF preview" tabIndex={0} {...stylex.props(styles.viewport)}>
        {state.status === 'loading' && <p role="status" {...stylex.props(styles.feedback)}>Opening PDF…</p>}
        {state.status === 'error' && <div {...stylex.props(styles.feedback)}><p role="status">Could not open this PDF.</p><Button size="compact" onClick={retry}>Try again</Button></div>}
        {state.status === 'ready' && <PdfPage pdf={state.pdf} page={page} zoom={ZOOM_LEVELS[zoomIndex]} />}
      </div>
    </section>
  </Sheet>;
}

function PdfPage({ pdf, page, zoom }: { pdf: PDFDocumentProxy; page: number; zoom: number }) {
  const frameRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [width, setWidth] = useState(0);
  const [renderedPage, setRenderedPage] = useState<number>();
  const [failedPage, setFailedPage] = useState<number>();

  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry.contentRect.width)));
    observer.observe(frame);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || width <= 0) return;
    let active = true;
    let render: RenderTask | undefined;
    async function draw(target: HTMLCanvasElement) {
      try {
        const pdfPage = await pdf.getPage(page);
        if (!active) return;
        const base = pdfPage.getViewport({ scale: 1 });
        const scale = Math.min(width, 920) * zoom / base.width;
        const viewport = pdfPage.getViewport({ scale });
        const density = Math.min(devicePixelRatio || 1, 2, MAX_CANVAS_EDGE / Math.max(viewport.width, viewport.height),
          Math.sqrt(MAX_CANVAS_PIXELS / (viewport.width * viewport.height)));
        target.width = Math.max(1, Math.floor(viewport.width * density));
        target.height = Math.max(1, Math.floor(viewport.height * density));
        target.style.width = viewport.width + 'px';
        target.style.height = viewport.height + 'px';
        render = pdfPage.render({ canvas: target, viewport, transform: [density, 0, 0, density, 0, 0] });
        await render.promise;
        if (active) { setRenderedPage(page); setFailedPage(undefined); }
      } catch {
        if (active) setFailedPage(page);
      }
    }
    void draw(canvas);
    return () => { active = false; render?.cancel(); };
  }, [pdf, page, width, zoom]);

  const visible = renderedPage === page && failedPage !== page;
  return <div ref={frameRef} {...stylex.props(styles.frame)}>
    {!visible && <p role="status" {...stylex.props(styles.feedback)}>{failedPage === page ? 'Could not display this page.' : 'Loading page…'}</p>}
    <canvas ref={canvasRef} role="img" aria-label={`PDF page ${page}`} hidden={!visible} {...stylex.props(visible && styles.canvas)} />
  </div>;
}

const styles = stylex.create({
  viewer: { width: '100%', display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0, color: tokens.text },
  header: { display: 'flex', flexShrink: 0, alignItems: 'center', gap: 8, padding: 'max(8px, env(safe-area-inset-top)) max(10px, env(safe-area-inset-right)) 6px max(16px, env(safe-area-inset-left))' },
  title: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: '1rem', lineHeight: 1.3, margin: 0 },
  toolbar: { display: 'flex', justifyContent: 'space-between', flexShrink: 0, gap: 4, paddingInline: 'max(4px, env(safe-area-inset-left)) max(4px, env(safe-area-inset-right))', borderBottomWidth: 1, borderBottomStyle: 'solid', borderBottomColor: tokens.border },
  controls: { display: 'flex', alignItems: 'center' },
  count: { fontSize: '.8125rem', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' },
  viewport: { flex: 1, minHeight: 0, overflow: 'auto', overscrollBehavior: 'contain', backgroundColor: tokens.surface, padding: '10px max(10px, env(safe-area-inset-right)) max(10px, env(safe-area-inset-bottom)) max(10px, env(safe-area-inset-left))' },
  frame: { width: '100%' },
  canvas: { display: 'block', marginInline: 'auto', backgroundColor: '#fff' },
  feedback: { padding: 12, margin: 0, color: tokens.muted, fontSize: '.875rem' },
});
