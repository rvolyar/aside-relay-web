import { isRecord } from "./responses"
import { lazy, Suspense, useEffect, useState } from 'react';
import { DIFF_FULLSCREEN_EVENT, type DiffFullscreenRequest } from './diff';

const DiffFullscreen = lazy(() => import('./DiffView').then(({ DiffFullscreen }) => ({ default: DiffFullscreen })));

// Keep the full-screen view mounted even when the source message is virtualized.
export function DiffFullscreenHost({ notify }: { notify: (text: string, kind?: 'success' | 'error') => void }) {
  const [request, setRequest] = useState<DiffFullscreenRequest>();
  useEffect(() => {
    function open(event: Event) {
      if (!(event instanceof CustomEvent)) return;
      const detail: unknown = event.detail;
      if (isRecord(detail) && typeof detail.source === 'string' && typeof detail.assumeDiff === 'boolean') {
        setRequest({ source: detail.source, assumeDiff: detail.assumeDiff });
      }
    }
    window.addEventListener(DIFF_FULLSCREEN_EVENT, open);
    return () => window.removeEventListener(DIFF_FULLSCREEN_EVENT, open);
  }, []);
  return request && <Suspense><DiffFullscreen source={request.source} assumeDiff={request.assumeDiff} notify={notify} onClose={() => setRequest(undefined)} /></Suspense>;
}
