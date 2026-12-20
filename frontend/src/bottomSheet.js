export const MOBILE_BREAKPOINT_PX = 768;

export function isMobileWidth(width) {
  return typeof width === 'number' && Number.isFinite(width) && width <= MOBILE_BREAKPOINT_PX;
}

export function detectKeyboardOpen(windowHeight, visualViewportHeight) {
  if (
    !Number.isFinite(windowHeight) ||
    !Number.isFinite(visualViewportHeight) ||
    windowHeight <= 0 ||
    visualViewportHeight <= 0
  ) {
    return false;
  }
  return windowHeight - visualViewportHeight >= 120;
}
