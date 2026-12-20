import test from 'node:test';
import assert from 'node:assert/strict';

import {
  detectKeyboardOpen,
  isMobileWidth,
  MOBILE_BREAKPOINT_PX,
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

test('detectKeyboardOpen identifies significant visualViewport height reduction', () => {
  assert.equal(detectKeyboardOpen(844, 844), false);
  assert.equal(detectKeyboardOpen(844, 780), false);
  assert.equal(detectKeyboardOpen(844, 520), true);
  assert.equal(detectKeyboardOpen(800, 460), true);
});
