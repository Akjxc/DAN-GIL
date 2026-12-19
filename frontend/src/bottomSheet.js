export const MOBILE_BREAKPOINT_PX = 768;

export const SNAP_STATES = ['collapsed', 'default', 'expanded'];

export const SNAP_LABELS = {
  collapsed: '접기',
  default: '기본',
  expanded: '펼치기',
};

export function isMobileWidth(width) {
  return typeof width === 'number' && Number.isFinite(width) && width <= MOBILE_BREAKPOINT_PX;
}

export function normalizeSnap(snap) {
  return SNAP_STATES.includes(snap) ? snap : 'default';
}

export function getNextSnap(current, direction) {
  const idx = SNAP_STATES.indexOf(normalizeSnap(current));
  if (direction === 'up') {
    return SNAP_STATES[Math.min(SNAP_STATES.length - 1, idx + 1)];
  }
  if (direction === 'down') {
    return SNAP_STATES[Math.max(0, idx - 1)];
  }
  return SNAP_STATES[idx];
}

export function cycleSnap(current) {
  const idx = SNAP_STATES.indexOf(normalizeSnap(current));
  return SNAP_STATES[(idx + 1) % SNAP_STATES.length];
}

/**
 * Resolve target snap state from a vertical drag gesture on the sheet handle.
 * Negative deltaY / velocityY means dragging UP (expanding).
 * Positive deltaY / velocityY means dragging DOWN (collapsing).
 */
export function resolveSnapFromDrag({
  startSnap = 'default',
  deltaY = 0,
  velocityY = 0,
  viewportHeight = 800,
} = {}) {
  const safeStart = normalizeSnap(startSnap);
  const startIdx = SNAP_STATES.indexOf(safeStart);
  const vh = Math.max(320, Number.isFinite(viewportHeight) ? viewportHeight : 800);

  const fastFlickThreshold = 0.45; // px/ms
  const singleStepThreshold = Math.max(40, vh * 0.09);
  const doubleStepThreshold = Math.max(160, vh * 0.34);

  let step = 0;
  if (Math.abs(deltaY) >= doubleStepThreshold) {
    step = deltaY < 0 ? 2 : -2;
  } else if (Math.abs(velocityY) >= fastFlickThreshold) {
    step = velocityY < 0 ? 1 : -1;
  } else if (Math.abs(deltaY) >= singleStepThreshold) {
    step = deltaY < 0 ? 1 : -1;
  }

  const nextIdx = Math.max(0, Math.min(SNAP_STATES.length - 1, startIdx + step));
  return SNAP_STATES[nextIdx];
}

/**
 * Compute pixel height of the bottom sheet for the given snap state and viewport.
 * Leaves room for the floating top search bar (~68px) and handles landscape and
 * virtual keyboard reductions cleanly.
 */
export function getSheetHeightPx(
  snap,
  viewportHeight = 800,
  {
    isLandscape = false,
    keyboardOpen = false,
    hasTopSlot = false,
    topSlotExtraPx = 0,
  } = {},
) {
  const safeSnap = normalizeSnap(snap);
  const vh = Math.max(240, Number.isFinite(viewportHeight) ? viewportHeight : 800);
  const topClearance = 72;
  const maxAllowed = Math.max(180, vh - topClearance);
  const extraSlotPx =
    Number.isFinite(topSlotExtraPx) && topSlotExtraPx > 0 ? Math.round(topSlotExtraPx) : 0;

  if (keyboardOpen) {
    if (safeSnap === 'collapsed') {
      return Math.min(maxAllowed, (isLandscape ? 88 : 104) + extraSlotPx);
    }
    // Keep sheet tall enough for chat messages + input without exceeding visualViewport
    return Math.round(Math.min(maxAllowed, Math.max(200, vh * 0.84)));
  }

  if (safeSnap === 'collapsed') {
    const base = isLandscape ? 82 : 104;
    const withSlot = hasTopSlot ? base + 44 + extraSlotPx : base;
    return Math.min(maxAllowed, withSlot);
  }
  if (safeSnap === 'expanded') {
    return Math.round(Math.min(maxAllowed, vh * (isLandscape ? 0.84 : 0.82)));
  }
  // default
  const defaultRatio = isLandscape ? 0.54 : 0.45;
  const minDefault = isLandscape ? 170 : 250;
  return Math.round(Math.min(maxAllowed, Math.max(minDefault, vh * defaultRatio)));
}

export function clampDragHeightPx(heightPx, viewportHeight = 800, { isLandscape = false } = {}) {
  const minH = isLandscape ? 72 : 88;
  const maxH = Math.max(minH + 40, (Number.isFinite(viewportHeight) ? viewportHeight : 800) - (isLandscape ? 56 : 68));
  return Math.max(minH, Math.min(maxH, Math.round(heightPx)));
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
