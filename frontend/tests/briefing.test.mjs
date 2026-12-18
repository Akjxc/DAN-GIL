import test from 'node:test';
import assert from 'node:assert/strict';

import {
  canApplyEnrichedBriefing,
  formatDurationLabel,
  formatIndoorRatioPercent,
  normalizeBriefing,
  shouldRequestEnrichedBriefing,
} from '../src/briefing.js';
import { requestEnrichedBriefing } from '../src/services/briefingService.js';

test('normalizeBriefing validates 2-3 non-empty lines, source, and opaque token', () => {
  const valid = normalizeBriefing({
    lines: ['계단이 없는 경로예요.', '제1공학관 엘리베이터를 타고 1층에서 4층으로 올라가요.'],
    source: 'fallback',
    token: 'abc.1234',
  });
  assert.deepEqual(valid, {
    lines: ['계단이 없는 경로예요.', '제1공학관 엘리베이터를 타고 1층에서 4층으로 올라가요.'],
    source: 'fallback',
    token: 'abc.1234',
  });

  // Rejects fewer than 2 or more than 3 lines
  assert.equal(normalizeBriefing({ lines: ['하나만'], source: 'fallback', token: null }), null);
  assert.equal(normalizeBriefing({ lines: ['1', '2', '3', '4'], source: 'gemini', token: 't' }), null);
  assert.equal(normalizeBriefing(null), null);
});

test('shouldRequestEnrichedBriefing and canApplyEnrichedBriefing enforce source=gemini, token match, and revision match', () => {
  const fallbackWithToken = {
    lines: ['계단이 없는 경로예요.', '엘리베이터를 이용해요.'],
    source: 'fallback',
    token: 'tok-1',
  };
  const fallbackWithoutToken = { ...fallbackWithToken, token: null };
  const alreadyGemini = { ...fallbackWithToken, source: 'gemini' };

  assert.equal(shouldRequestEnrichedBriefing(fallbackWithToken), true);
  assert.equal(shouldRequestEnrichedBriefing(fallbackWithoutToken), false);
  assert.equal(shouldRequestEnrichedBriefing(alreadyGemini), false);

  const validGemini = {
    lines: ['계단 없이 이동할 수 있어요.', '엘리베이터로 이동해요.'],
    source: 'gemini',
    token: 'tok-1',
  };

  assert.equal(
    canApplyEnrichedBriefing(validGemini, {
      currentToken: 'tok-1',
      requestRevision: 5,
      currentRevision: 5,
    }),
    true,
  );
  // Rejects fallback source
  assert.equal(
    canApplyEnrichedBriefing(
      { ...validGemini, source: 'fallback' },
      { currentToken: 'tok-1', requestRevision: 5, currentRevision: 5 },
    ),
    false,
  );
  // Rejects mismatched token
  assert.equal(
    canApplyEnrichedBriefing(
      { ...validGemini, token: 'tok-other' },
      { currentToken: 'tok-1', requestRevision: 5, currentRevision: 5 },
    ),
    false,
  );
  // Rejects stale route revision
  assert.equal(
    canApplyEnrichedBriefing(validGemini, {
      currentToken: 'tok-1',
      requestRevision: 4,
      currentRevision: 5,
    }),
    false,
  );
});

test('requestEnrichedBriefing posts ONLY {token} and returns null on failure without throwing', async () => {
  const originalFetch = globalThis.fetch;
  const captured = [];

  try {
    globalThis.fetch = async (url, options) => {
      captured.push({ url, options, body: JSON.parse(options.body) });
      return new Response(
        JSON.stringify({
          lines: ['계단 없이 이동할 수 있어요.', '제1공학관 엘리베이터로 1층에서 4층으로 이동해요.'],
          source: 'gemini',
          token: 'opaque.token',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const ok = await requestEnrichedBriefing('opaque.token');
    assert.equal(captured.length, 1);
    assert.equal(captured[0].url, '/api/briefing');
    assert.deepEqual(Object.keys(captured[0].body), ['token']);
    assert.equal(captured[0].body.token, 'opaque.token');
    assert.equal(ok.source, 'gemini');

    // Non-200 returns null cleanly
    globalThis.fetch = async () => new Response('{"detail":{"code":"briefing_unavailable"}}', { status: 404 });
    assert.equal(await requestEnrichedBriefing('opaque.token'), null);

    // Network failure returns null cleanly
    globalThis.fetch = async () => {
      throw new TypeError('network down');
    };
    assert.equal(await requestEnrichedBriefing('opaque.token'), null);

    // AbortError propagates so caller can distinguish abort
    globalThis.fetch = async () => {
      throw new DOMException('Aborted', 'AbortError');
    };
    await assert.rejects(
      () => requestEnrichedBriefing('opaque.token'),
      (err) => err?.name === 'AbortError',
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('metric formatting helpers safely handle null and invalid values', () => {
  assert.equal(formatIndoorRatioPercent(0.65), '65%');
  assert.equal(formatIndoorRatioPercent(null), null);
  assert.equal(formatIndoorRatioPercent(undefined), null);
  assert.equal(formatIndoorRatioPercent(Number.NaN), null);

  assert.equal(formatDurationLabel(45), '45초');
  assert.equal(formatDurationLabel(120), '2분');
  assert.equal(formatDurationLabel(150), '2분 30초');
  assert.equal(formatDurationLabel(null), null);
  assert.equal(formatDurationLabel(-5), null);
});
