import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildAlternativeComparePayload,
  buildStrictConditionsFromAlternativeRequest,
  formatActiveRouteStairSummary,
  formatAlternativeStairBadge,
  hasAlternativeRequest,
  normalizeAlternativesResponse,
  revalidateSelectedCandidate,
} from '../src/alternatives.js';
import { requestRouteAlternatives } from '../src/services/routeService.js';

const baseAltRequest = {
  departure_at: '2026-12-18T14:00:00+09:00',
  start_node_id: 'bearStatue',
  end_node_id: 'libraryEntranceF3',
  metric: 'indoor_priority',
  excluded_edge_ids: ['edgeA'],
  exclude_kinds: [],
  exclude_conditions: ['stair'],
  allow_exceptions: false,
};

const sampleOkRoute = {
  status: 'ok',
  metric: 'cost',
  nodes: [{ id: 'bearStatue', name: '곰상' }, { id: 'libraryEntranceF3', name: '도서관 3층' }],
  edges: [{ id: 'e1', from: 'bearStatue', to: 'libraryEntranceF3', kind: 'outdoorPath', condition: 'stair', is_exception: true }],
  metrics: {
    distance_m: 120,
    indoor_distance_m: 0,
    indoor_ratio: 0,
    duration_seconds: null,
    stair_sections: 1,
    stairs_count: null,
  },
  briefing: { source: 'fallback', lines: ['곰상에서 도서관 3층으로 이동합니다.'], token: null },
};

test('hasAlternativeRequest authorizes prompt only on strict stair no_route with alternative_request', () => {
  assert.equal(
    hasAlternativeRequest({ status: 'no_route', alternative_request: baseAltRequest }),
    true,
  );
  assert.equal(hasAlternativeRequest({ status: 'no_route', alternative_request: null }), false);
  assert.equal(hasAlternativeRequest({ status: 'no_route' }), false);
  assert.equal(hasAlternativeRequest({ status: 'ok', alternative_request: baseAltRequest }), false);
  assert.equal(
    hasAlternativeRequest({
      status: 'no_route',
      alternative_request: { ...baseAltRequest, allow_exceptions: true },
    }),
    false,
  );
  assert.equal(
    hasAlternativeRequest({
      status: 'no_route',
      alternative_request: { ...baseAltRequest, exclude_conditions: [] },
    }),
    false,
  );
  assert.equal(
    hasAlternativeRequest({
      status: 'no_route',
      alternative_request: { ...baseAltRequest, metric: 'distance' },
    }),
    false,
  );
});

test('buildAlternativeComparePayload preserves full alternative_request, merges personal exclusions, and keeps allow_exceptions=false', () => {
  const payload = buildAlternativeComparePayload(baseAltRequest, {
    extraExcludedEdgeIds: ['edgeB', 'edgeA'],
  });
  assert.equal(payload.start_node_id, 'bearStatue');
  assert.equal(payload.end_node_id, 'libraryEntranceF3');
  assert.equal(payload.metric, 'indoor_priority');
  assert.equal(payload.departure_at, '2026-12-18T14:00:00+09:00');
  assert.deepEqual(payload.exclude_conditions, ['stair']);
  assert.deepEqual(payload.excluded_edge_ids, ['edgeA', 'edgeB']);
  assert.equal(payload.allow_exceptions, false);
  assert.equal(payload.compare_alternatives, true);
});

test('normalizeAlternativesResponse handles 0, 1, 2 candidates without auto-selecting and handles newly available strict ok route', () => {
  // 0 candidates
  const zero = normalizeAlternativesResponse({
    status: 'no_route',
    nodes: [],
    edges: [],
    alternatives: [],
  });
  assert.equal(zero.kind, 'alternatives');
  assert.equal(zero.route, null);
  assert.equal(zero.alternatives.length, 0);

  // 1 candidate
  const one = normalizeAlternativesResponse({
    status: 'no_route',
    nodes: [],
    edges: [],
    alternatives: [
      { kind: 'min_stairs', label: '최소 계단 구간', includes_stairs: true, route: sampleOkRoute },
    ],
  });
  assert.equal(one.kind, 'alternatives');
  assert.equal(one.route, null);
  assert.equal(one.alternatives.length, 1);
  assert.equal(one.alternatives[0].label, '최소 계단 구간');

  // 2 candidates + ignores invalid/duplicate entries
  const two = normalizeAlternativesResponse({
    status: 'no_route',
    nodes: [],
    edges: [],
    alternatives: [
      { kind: 'min_stairs', label: '최소 계단 구간', includes_stairs: true, route: sampleOkRoute },
      { kind: 'min_stairs', label: '중복', includes_stairs: true, route: sampleOkRoute },
      { kind: 'unknown_kind', label: '무시', includes_stairs: false, route: sampleOkRoute },
      { kind: 'outdoor_gentle', label: '야외 완경사', includes_stairs: false, route: sampleOkRoute },
    ],
  });
  assert.equal(two.kind, 'alternatives');
  assert.equal(two.route, null);
  assert.equal(two.alternatives.length, 2);
  assert.deepEqual(
    two.alternatives.map((a) => a.kind),
    ['min_stairs', 'outdoor_gentle'],
  );

  // Strict path newly available returns normal ok
  const strictOk = normalizeAlternativesResponse(sampleOkRoute);
  assert.equal(strictOk.kind, 'strict_available');
  assert.equal(strictOk.route, sampleOkRoute);
  assert.equal(strictOk.alternatives.length, 0);
});

test('buildStrictConditionsFromAlternativeRequest preserves metric, departure_at, and exclusions', () => {
  const indoorCond = buildStrictConditionsFromAlternativeRequest(baseAltRequest);
  assert.equal(indoorCond.start, 'bearStatue');
  assert.equal(indoorCond.end, 'libraryEntranceF3');
  assert.equal(indoorCond.mode, 'indoor');
  assert.equal(indoorCond.indoorAvoidStairs, true);
  assert.equal(indoorCond.avoid, true);
  assert.equal(indoorCond.departureAt, '2026-12-18T14:00:00+09:00');
  assert.deepEqual(indoorCond.excludedEdgeIds, ['edgeA']);

  const costCond = buildStrictConditionsFromAlternativeRequest({
    ...baseAltRequest,
    metric: 'cost',
    departure_at: null,
  });
  assert.equal(costCond.mode, 'accessible');
  assert.equal(costCond.indoorAvoidStairs, false);
  assert.equal(costCond.avoid, true);
  assert.equal(costCond.departureAt, undefined);
});

test('formatAlternativeStairBadge reflects stair inclusion without inventing unverified step counts', () => {
  assert.equal(
    formatAlternativeStairBadge({ includes_stairs: false, route: sampleOkRoute }),
    '계단 없음',
  );
  assert.equal(
    formatAlternativeStairBadge({ includes_stairs: true, route: sampleOkRoute }),
    '계단 포함 · 1개 구간',
  );
  assert.equal(
    formatAlternativeStairBadge({
      includes_stairs: true,
      route: { ...sampleOkRoute, metrics: { ...sampleOkRoute.metrics, stairs_count: 14 } },
    }),
    '계단 포함 · 14단',
  );
});

test('requestRouteAlternatives posts entire alternative_request with compare_alternatives=true and allow_exceptions=false', async () => {
  const originalFetch = globalThis.fetch;
  let captured = null;
  globalThis.fetch = async (url, init) => {
    captured = { url, method: init.method, body: JSON.parse(init.body) };
    return new Response(
      JSON.stringify({ status: 'no_route', nodes: [], edges: [], alternatives: [] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  try {
    const res = await requestRouteAlternatives(baseAltRequest, undefined, {
      extraExcludedEdgeIds: ['edgeExtra'],
    });
    assert.equal(res.status, 'no_route');
    assert.equal(captured.url, '/api/routes');
    assert.equal(captured.method, 'POST');
    assert.equal(captured.body.compare_alternatives, true);
    assert.equal(captured.body.allow_exceptions, false);
    assert.equal(captured.body.metric, 'indoor_priority');
    assert.equal(captured.body.departure_at, '2026-12-18T14:00:00+09:00');
    assert.deepEqual(captured.body.excluded_edge_ids, ['edgeA', 'edgeExtra']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('formatActiveRouteStairSummary reports actual stair sections and unknown step counts honestly', () => {
  assert.equal(
    formatActiveRouteStairSummary(sampleOkRoute, {
      kind: 'min_stairs',
      label: '최소 계단 구간',
      includes_stairs: true,
    }),
    '계단 1구간 포함 (단수 미확인)',
  );
  assert.equal(
    formatActiveRouteStairSummary(
      { ...sampleOkRoute, metrics: { ...sampleOkRoute.metrics, stairs_count: 14 } },
      { kind: 'min_stairs', label: '최소 계단 구간', includes_stairs: true },
    ),
    '계단 1구간 포함 (14단)',
  );
  assert.equal(
    formatActiveRouteStairSummary(
      { ...sampleOkRoute, edges: [{ id: 'e1', condition: 'flat' }], metrics: { stair_sections: 0, stairs_count: 0 } },
      null,
    ),
    null,
  );
});

test('ordinary stairs stay in statistics without triggering a warning', () => {
  for (const metric of ['distance', 'indoor_priority', 'cost']) {
    for (const stairs_count of [null, 14]) {
      const route = { metric, metrics: { stair_sections: 1, stairs_count }, exclude_conditions: [] };
      assert.equal(formatActiveRouteStairSummary(route), null);
    }
  }
  assert.equal(formatActiveRouteStairSummary({ metric: 'distance', edges: [{ condition: 'stair' }] }), null);
});

test('indoor preference keeps ordinary stairs out of warnings but preserves stair alternatives', () => {
  const indoor = { ...sampleOkRoute, metric: 'indoor_priority', exclude_conditions: [] };
  assert.equal(formatActiveRouteStairSummary(indoor), null);
  assert.match(formatActiveRouteStairSummary(indoor, { includes_stairs: true }), /계단 1구간 포함/);
  assert.match(formatActiveRouteStairSummary({ ...indoor, exclude_conditions: ['stair'] }), /계단 1구간 포함/);
});

test('revalidateSelectedCandidate rejects strict_available or changed/blocked candidates without silently swapping', () => {
  const candidate = {
    kind: 'min_stairs',
    label: '최소 계단 구간',
    includes_stairs: true,
    route: sampleOkRoute,
  };

  // Unchanged valid candidate passes
  const okRes = revalidateSelectedCandidate(
    candidate,
    { kind: 'alternatives', alternatives: [candidate] },
    { activeBlocks: [], excludedEdgeIds: [] },
  );
  assert.equal(okRes.ok, true);
  assert.equal(okRes.candidate.kind, 'min_stairs');

  // Newly available strict route does NOT silently swap
  const strictRes = revalidateSelectedCandidate(
    candidate,
    { kind: 'strict_available', route: sampleOkRoute, alternatives: [] },
  );
  assert.equal(strictRes.ok, false);
  assert.equal(strictRes.reason, 'strict_available');

  // Newly blocked edge invalidates candidate and surfaces refreshed list
  const blockedRes = revalidateSelectedCandidate(
    candidate,
    { kind: 'alternatives', alternatives: [candidate] },
    { activeBlocks: [{ target_type: 'edge', target_id: 'e1', reason: '폐쇄' }] },
  );
  assert.equal(blockedRes.ok, false);
  assert.equal(blockedRes.reason, 'changed');
});
