import test from 'node:test';
import assert from 'node:assert/strict';

import {
  clampDragHeightPx,
  cycleSnap,
  detectKeyboardOpen,
  getNextSnap,
  getSheetHeightPx,
  isMobileWidth,
  MOBILE_BREAKPOINT_PX,
  resolveSnapFromDrag,
} from '../src/bottomSheet.js';

test('isMobileWidth strictly matches max-width: 768px breakpoint', () => {
  assert.equal(MOBILE_BREAKPOINT_PX, 768);
  assert.equal(isMobileWidth(360), true);
  assert.equal(isMobileWidth(390), true);
  assert.equal(isMobileWidth(768), true);
  assert.equal(isMobileWidth(769), false);
  assert.equal(isMobileWidth(1366), false);
  assert.equal(isMobileWidth(1440), false);
});

test('getNextSnap and cycleSnap transition cleanly across collapsed, default, expanded', () => {
  assert.equal(getNextSnap('collapsed', 'up'), 'default');
  assert.equal(getNextSnap('default', 'up'), 'expanded');
  assert.equal(getNextSnap('expanded', 'up'), 'expanded');
  assert.equal(getNextSnap('expanded', 'down'), 'default');
  assert.equal(getNextSnap('default', 'down'), 'collapsed');
  assert.equal(getNextSnap('collapsed', 'down'), 'collapsed');

  assert.equal(cycleSnap('collapsed'), 'default');
  assert.equal(cycleSnap('default'), 'expanded');
  assert.equal(cycleSnap('expanded'), 'collapsed');
});

test('resolveSnapFromDrag handles gentle drag, fast flick, and double-step drag', () => {
  // Small jitter keeps current snap
  assert.equal(
    resolveSnapFromDrag({ startSnap: 'default', deltaY: -12, velocityY: -0.05, viewportHeight: 844 }),
    'default',
  );
  // Upward drag expands
  assert.equal(
    resolveSnapFromDrag({ startSnap: 'default', deltaY: -110, velocityY: -0.2, viewportHeight: 844 }),
    'expanded',
  );
  // Downward drag collapses
  assert.equal(
    resolveSnapFromDrag({ startSnap: 'default', deltaY: 110, velocityY: 0.2, viewportHeight: 844 }),
    'collapsed',
  );
  // Fast upward flick from collapsed -> default
  assert.equal(
    resolveSnapFromDrag({ startSnap: 'collapsed', deltaY: -25, velocityY: -0.7, viewportHeight: 844 }),
    'default',
  );
  // Large drag from collapsed -> expanded
  assert.equal(
    resolveSnapFromDrag({ startSnap: 'collapsed', deltaY: -340, velocityY: -0.3, viewportHeight: 844 }),
    'expanded',
  );
});

test('getSheetHeightPx respects portrait, landscape, keyboard-open, and top-clearance bounds', () => {
  const collapsed = getSheetHeightPx('collapsed', 844);
  const def = getSheetHeightPx('default', 844);
  const expanded = getSheetHeightPx('expanded', 844);
  assert.ok(collapsed < def && def < expanded);
  assert.ok(expanded <= 844 - 72);

  // Landscape stays inside viewport minus top bar clearance
  const landscapeExpanded = getSheetHeightPx('expanded', 360, { isLandscape: true });
  assert.ok(landscapeExpanded <= 360 - 72);
  assert.ok(landscapeExpanded >= 200);

  // Keyboard open fits within reduced visualViewport height
  const kbExpanded = getSheetHeightPx('expanded', 420, { keyboardOpen: true });
  assert.ok(kbExpanded <= 420 - 72);
  assert.ok(kbExpanded >= 200);

  // Clamp drag height keeps sheet inside usable bounds
  assert.equal(clampDragHeightPx(10, 844), 88);
  assert.equal(clampDragHeightPx(2000, 844), 844 - 68);
});

test('detectKeyboardOpen identifies significant visualViewport height reduction', () => {
  assert.equal(detectKeyboardOpen(844, 844), false);
  assert.equal(detectKeyboardOpen(844, 780), false);
  assert.equal(detectKeyboardOpen(844, 520), true);
  assert.equal(detectKeyboardOpen(800, 460), true);
});

test('getSheetHeightPx expands collapsed height for stacked exclusion bar + timeline without exceeding viewport', () => {
  const portraitBase = getSheetHeightPx('collapsed', 800, { hasTopSlot: true });
  const portraitStacked = getSheetHeightPx('collapsed', 800, {
    hasTopSlot: true,
    topSlotExtraPx: 54,
  });
  assert.equal(portraitStacked, portraitBase + 54);
  assert.ok(portraitStacked <= 800 - 72);

  const landscapeStacked = getSheetHeightPx('collapsed', 360, {
    isLandscape: true,
    hasTopSlot: true,
    topSlotExtraPx: 48,
  });
  assert.ok(landscapeStacked > getSheetHeightPx('collapsed', 360, { isLandscape: true, hasTopSlot: true }));
  assert.ok(landscapeStacked <= 360 - 72);
});
