export function isIOSHomeScreenApp() {
  return 'standalone' in navigator && navigator.standalone === true;
}

export function navigateRelay(path: string, state: Record<string, unknown> = {}) {
  // Native iOS edge swipes take precedence over web touch events when there is a history entry to visit.
  if (isIOSHomeScreenApp()) history.replaceState(state, '', path);
  else history.pushState(state, '', path);
}
