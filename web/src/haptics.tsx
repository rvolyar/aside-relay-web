import { createContext, useContext, useRef, type ReactElement } from 'react';
import * as stylex from '@stylexjs/stylex';

// Keep the setting used by the original Send trial.
export const HAPTICS_STORAGE_KEY = 'asideRelaySendHaptics';
export const HapticsContext = createContext(false);
const TAP_SLOP = 10;

export function loadHapticsPreference(): boolean | undefined {
  const isIPhone = navigator.platform === 'iPhone' || /\biPhone\b/.test(navigator.userAgent);
  if (!isIPhone || !('switch' in HTMLInputElement.prototype)) return undefined;
  try { return localStorage.getItem(HAPTICS_STORAGE_KEY) === 'on'; }
  catch { return false; }
}

export function HapticPress({ children, disabled, rounded, grow, fullWidth, onTap }: {
  children: ReactElement; disabled?: boolean; rounded?: boolean; grow?: boolean; fullWidth?: boolean; onTap?: () => void;
}) {
  const enabled = useContext(HapticsContext);
  const surface = useRef<HTMLSpanElement>(null);
  if (!enabled) return children;
  return <span ref={surface} {...stylex.props(styles.surface, grow && styles.grow, fullWidth && styles.fullWidth)}>
    {children}
    {!disabled && <NativeHapticTarget rounded={rounded} onTap={onTap ?? (() => {
      const button = surface.current?.firstElementChild;
      if (button instanceof HTMLButtonElement && !button.disabled) button.click();
    })} />}
  </span>;
}

export function HapticTarget({ onTap, rounded }: { onTap: () => void; rounded?: boolean }) {
  return useContext(HapticsContext) ? <NativeHapticTarget onTap={onTap} rounded={rounded} /> : null;
}

function NativeHapticTarget({ onTap, rounded }: { onTap: () => void; rounded?: boolean }) {
  const start = useRef<{ id: number; x: number; y: number }>(undefined);
  const tapped = useRef(false);
  function isNearStart(touch: { identifier: number; clientX: number; clientY: number } | undefined) {
    const origin = start.current;
    return !!touch && !!origin && touch.identifier === origin.id
      && Math.hypot(touch.clientX - origin.x, touch.clientY - origin.y) <= TAP_SLOP;
  }

  // Safari supplies the haptic when a real touch toggles a native switch.
  // The original button still handles keyboard input and assistive technology.
  return <input type="checkbox" data-haptic-target="" aria-hidden="true" tabIndex={-1}
    ref={element => element?.setAttribute('switch', '')}
    {...stylex.props(styles.target, rounded && styles.rounded)}
    onMouseDown={event => event.preventDefault()}
    onClick={event => { if (!event.nativeEvent.isTrusted) tapped.current = false; }}
    onTouchStart={event => {
      tapped.current = false;
      const touch = event.touches.length === 1 ? event.touches[0] : undefined;
      start.current = touch && { id: touch.identifier, x: touch.clientX, y: touch.clientY };
    }}
    onTouchMove={event => {
      if (event.touches.length !== 1 || !isNearStart(event.touches[0])) start.current = undefined;
    }}
    onTouchEnd={event => {
      tapped.current = !event.touches.length && isNearStart(event.changedTouches[0]);
      start.current = undefined;
    }}
    onTouchCancel={() => { start.current = undefined; tapped.current = false; }}
    onInput={event => {
      event.stopPropagation();
      const shouldAct = tapped.current && event.nativeEvent.isTrusted;
      tapped.current = false;
      if (shouldAct) onTap();
    }} />;
}

const styles = stylex.create({
  surface: { position: 'relative', display: 'inline-flex', flexShrink: 0 },
  grow: { flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0 },
  fullWidth: { display: 'flex' },
  target: { display: 'none', '@media (pointer: coarse) and (hover: none)': { display: 'block' }, position: 'absolute', inset: 0, width: '100%', height: '100%', margin: 0, opacity: 0, appearance: 'auto', touchAction: 'manipulation' },
  rounded: { clipPath: 'circle(50%)' },
});
