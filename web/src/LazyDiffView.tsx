import { lazy, Suspense, type ComponentProps } from 'react';

const Diff = lazy(() => import('./DiffView').then(module => ({ default: module.DiffView })));

export function DiffView(props: ComponentProps<typeof Diff>) {
  return <Suspense fallback={<p role="status">Loading changes…</p>}><Diff {...props} /></Suspense>;
}
