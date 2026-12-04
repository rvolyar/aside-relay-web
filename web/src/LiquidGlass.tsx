import { createContext, lazy, Suspense, useContext } from 'react';

export const LiquidGlassEnabled = createContext(false);
const GlassEffect = lazy(() => import('./LiquidGlassEffect'));

export function LiquidGlassLayer({ refract = false }: { refract?: boolean }) {
  const enabled = useContext(LiquidGlassEnabled);
  return enabled ? <Suspense fallback={null}><GlassEffect refract={refract} /></Suspense> : null;
}
