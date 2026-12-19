import test from 'node:test';
import assert from 'node:assert/strict';

import {
  blockAffectsRoute,
  blockKey,
  buildBuildingAnchors,
  buildDisambiguatedTargetLabels,
  filterActiveBlocks,
  findRelevantNewBlocks,
  formatExpiryTimeKst,
  getBlockTrackingId,
  getNextExpiryDelayMs,
  groupBlockMarkers,
  hasDuplicateActiveReport,
  mergeReportIntoBlocks,
  resolveBlockMarker,
} from '../src/reports.js';
import {
  fetchActiveBlocks,
  ReportApiError,
  submitReport,
} from '../src/services/reportService.js';

const NOW = Date.parse('2026-12-17T03:30:00Z');
const ACTIVE_EXPIRY = '2026-12-17T05:00:00Z';
const EXPIRED_EXPIRY = '2026-12-17T03:00:00Z';

const ELEVATOR_REPORT = {
  id: 'rep-1',
  target_type: 'node',
  target_id: 'engineering1Elevator',
  reason: '고장',
  reported_at: '2026-12-17T03:00:00Z',
  expires_at: ACTIVE_EXPIRY,
};

test('filterActiveBlocks, mergeReportIntoBlocks, and duplicate detection respect expiry and distinct reasons', () => {
  const expired = { ...ELEVATOR_REPORT, id: 'rep-old', expires_at: EXPIRED_EXPIRY };
  const active = filterActiveBlocks([expired, ELEVATOR_REPORT, ELEVATOR_REPORT], NOW);
  assert.equal(active.length, 1);
  assert.equal(active[0].id, 'rep-1');

  assert.ok(
    hasDuplicateActiveReport(
      active,
      { target_type: 'node', target_id: 'engineering1Elevator', reason: '고장' },
      NOW,
    ),
  );
  // Different reason on same target is allowed
  assert.equal(
    hasDuplicateActiveReport(
      active,
      { target_type: 'node', target_id: 'engineering1Elevator', reason: '공사' },
      NOW,
    ),
    null,
  );
  // Once expired, same target+reason is no longer duplicate
  assert.equal(
    hasDuplicateActiveReport(
      active,
      { target_type: 'node', target_id: 'engineering1Elevator', reason: '고장' },
      Date.parse(ACTIVE_EXPIRY),
    ),
    null,
  );

  const differentReason = {
    ...ELEVATOR_REPORT,
    id: 'rep-2',
    reason: '공사',
    expires_at: '2026-12-17T05:15:00Z',
  };
  const merged = mergeReportIntoBlocks(active, differentReason, NOW);
  assert.equal(merged.length, 2);
  assert.equal(getNextExpiryDelayMs(merged, NOW), Date.parse(ACTIVE_EXPIRY) - NOW + 50);
  assert.equal(formatExpiryTimeKst(ACTIVE_EXPIRY), '14:00 KST');
});

test('findRelevantNewBlocks triggers once per relevant block and ignores unrelated or expired blocks', () => {
  const route = {
    nodes: [{ id: 'dentalJc' }, { id: 'engineering1Elevator' }, { id: 'bearStatue' }],
    edges: [{ id: 'e1' }, { id: 'e2' }],
  };
  const unrelated = {
    id: 'rep-unrelated',
    target_type: 'node',
    target_id: 'libraryEntranceF1',
    reason: '폐쇄',
    reported_at: '2026-12-17T03:00:00Z',
    expires_at: ACTIVE_EXPIRY,
  };
  const edgeBlock = {
    id: 'rep-edge',
    target_type: 'edge',
    target_id: 'e2',
    reason: '공사',
    reported_at: '2026-12-17T03:05:00Z',
    expires_at: ACTIVE_EXPIRY,
  };

  assert.equal(blockAffectsRoute(ELEVATOR_REPORT, route), true);
  assert.equal(blockAffectsRoute(unrelated, route), false);
  assert.equal(blockAffectsRoute(edgeBlock, route), true);

  const handled = new Set();
  const firstPass = findRelevantNewBlocks([ELEVATOR_REPORT, unrelated, edgeBlock], route, handled, NOW);
  assert.deepEqual(
    firstPass.map((b) => b.id),
    ['rep-1', 'rep-edge'],
  );

  for (const b of firstPass) {
    handled.add(getBlockTrackingId(b));
    handled.add(blockKey(b));
  }
  const secondPass = findRelevantNewBlocks([ELEVATOR_REPORT, unrelated, edgeBlock], route, handled, NOW);
  assert.deepEqual(secondPass, []);
});

test('resolveBlockMarker and groupBlockMarkers place unmapped indoor nodes at building-level anchor', () => {
  const nodes = [
    {
      id: 'engineering1EntranceF1',
      name: '제1공학관 1층 출입구',
      buildingId: 'engineering1',
      latitude: 37.3204,
      longitude: 127.1262,
    },
    {
      id: 'engineering1EntranceF4',
      name: '제1공학관 4층 출입구',
      buildingId: 'engineering1',
      latitude: 37.3208,
      longitude: 127.1266,
    },
    {
      id: 'engineering1Elevator',
      name: '제1공학관 엘리베이터',
      buildingId: 'engineering1',
      kind: 'elevator',
    },
    {
      id: 'bearStatue',
      name: '곰상(평화의광장)',
      latitude: 37.3215,
      longitude: 127.1275,
    },
  ];
  const nodesById = Object.fromEntries(nodes.map((n) => [n.id, n]));
  const buildingAnchors = buildBuildingAnchors(nodes);

  const resolvedUnmapped = resolveBlockMarker(ELEVATOR_REPORT, { nodesById, buildingAnchors });
  assert.equal(resolvedUnmapped.hasAnchor, true);
  assert.equal(resolvedUnmapped.isBuildingLevel, true);
  assert.equal(resolvedUnmapped.buildingId, 'engineering1');
  assert.equal(resolvedUnmapped.buildingName, '제1공학관');
  assert.ok(Math.abs(resolvedUnmapped.latitude - 37.3206) < 1e-6);

  const mappedBlock = {
    id: 'rep-mapped',
    target_type: 'node',
    target_id: 'bearStatue',
    reason: '침수',
    reported_at: '2026-12-17T03:00:00Z',
    expires_at: ACTIVE_EXPIRY,
  };
  const secondBuildingBlock = {
    ...ELEVATOR_REPORT,
    id: 'rep-eng1-2',
    reason: '공사',
  };

  const { markers, unplaced } = groupBlockMarkers(
    [ELEVATOR_REPORT, secondBuildingBlock, mappedBlock],
    { nodesById, buildingAnchors },
    NOW,
  );
  assert.equal(unplaced.length, 0);
  assert.equal(markers.length, 2);

  const buildingMarker = markers.find((m) => m.isBuildingLevel);
  assert.equal(buildingMarker.count, 2);
  assert.match(buildingMarker.shortLabel, /제1공학관 통제 2건/);

  const exactMarker = markers.find((m) => !m.isBuildingLevel);
  assert.equal(exactMarker.count, 1);
  assert.equal(exactMarker.latitude, 37.3215);
});

test('submitReport sends only 3 allowed fields and handles 503/429 gracefully without fake success', async () => {
  const originalFetch = globalThis.fetch;
  let capturedRequest = null;

  try {
    globalThis.fetch = async (url, options) => {
      capturedRequest = { url, options, body: JSON.parse(options.body) };
      return new Response(JSON.stringify(ELEVATOR_REPORT), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const result = await submitReport({
      target_type: 'node',
      target_id: 'engineering1Elevator',
      reason: '고장',
    });
    assert.equal(capturedRequest.url, '/api/reports');
    assert.equal(capturedRequest.options.method, 'POST');
    assert.deepEqual(Object.keys(capturedRequest.body).sort(), ['reason', 'target_id', 'target_type']);
    assert.equal(result.id, 'rep-1');

    // 503 reports_unavailable
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          detail: { code: 'reports_unavailable', message: '현재 통제 제보를 확인할 수 없습니다.' },
        }),
        { status: 503, headers: { 'Content-Type': 'application/json' } },
      );

    await assert.rejects(
      () =>
        submitReport({
          target_type: 'node',
          target_id: 'engineering1Elevator',
          reason: '고장',
        }),
      (err) => err instanceof ReportApiError && err.status === 503 && err.code === 'reports_unavailable',
    );

    // 429 rate limited
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ detail: { code: 'report_rate_limited' } }), {
        status: 429,
        headers: { 'Content-Type': 'application/json' },
      });

    await assert.rejects(
      () =>
        submitReport({
          target_type: 'node',
          target_id: 'engineering1Elevator',
          reason: '고장',
        }),
      (err) => err instanceof ReportApiError && err.status === 429 && err.code === 'report_rate_limited',
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('fetchActiveBlocks uses no-store cache and surfaces 503 cleanly', async () => {
  const originalFetch = globalThis.fetch;
  let capturedOptions = null;

  try {
    globalThis.fetch = async (url, options) => {
      capturedOptions = { url, options };
      return new Response(JSON.stringify([ELEVATOR_REPORT]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const list = await fetchActiveBlocks();
    assert.equal(capturedOptions.url, '/api/blocks');
    assert.equal(capturedOptions.options.cache, 'no-store');
    assert.equal(list.length, 1);

    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          detail: { code: 'reports_unavailable', message: '현재 통제 제보를 확인할 수 없습니다.' },
        }),
        { status: 503, headers: { 'Content-Type': 'application/json' } },
      );

    await assert.rejects(
      () => fetchActiveBlocks(),
      (err) => err instanceof ReportApiError && err.status === 503 && err.code === 'reports_unavailable',
    );

    // Nested 503 detail object is also parsed cleanly
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          detail: {
            detail: {
              code: 'reports_unavailable',
              message: '중첩 오류: 실시간 통제 저장소를 확인할 수 없습니다.',
            },
          },
        }),
        { status: 503, headers: { 'Content-Type': 'application/json' } },
      );

    await assert.rejects(
      () => fetchActiveBlocks(),
      (err) =>
        err instanceof ReportApiError &&
        err.status === 503 &&
        err.code === 'reports_unavailable' &&
        err.message.includes('실시간 통제 저장소'),
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('findRelevantNewBlocks detects a brand-new report ID for the same target and reason', () => {
  const route = {
    nodes: [{ id: 'engineering1Elevator' }],
    edges: [],
  };
  const handled = new Set(['rep-1', blockKey(ELEVATOR_REPORT)]);
  const replacementReport = {
    ...ELEVATOR_REPORT,
    id: 'rep-2-new',
  };
  const relevant = findRelevantNewBlocks([replacementReport], route, handled, NOW);
  assert.equal(relevant.length, 1);
  assert.equal(relevant[0].id, 'rep-2-new');
});

test('buildDisambiguatedTargetLabels disambiguates duplicate edge labels with Korean endpoints without leaking raw IDs', () => {
  const nodes = [
    { id: 'eng1F1', name: '제1공학관 1층 출입구', buildingId: 'engineering1', floor: 1 },
    { id: 'eng1F4', name: '제1공학관 4층 출입구', buildingId: 'engineering1', floor: 4 },
    { id: 'eng2F2', name: '제2공학관 2층 출입구', buildingId: 'engineering2', floor: 2 },
    { id: 'eng2F4', name: '제2공학관 4층 출입구', buildingId: 'engineering2', floor: 4 },
  ];
  const nodesById = Object.fromEntries(nodes.map((n) => [n.id, n]));

  const edges = [
    { id: 'edgeDupA', name: '공학관 연결 통로', from: 'eng1F1', to: 'eng2F2' },
    { id: 'edgeDupB', name: '공학관 연결 통로', from: 'eng1F4', to: 'eng2F4' },
    { id: 'edgeUnique', name: '제1공학관 4층 복도', from: 'eng1F4', to: 'eng1F1' },
    { id: 'edgeMissingA', name: '미확인 연결 통로', from: 'unknownFromA', to: 'unknownToA' },
    { id: 'edgeMissingB', name: '미확인 연결 통로', from: 'eng1F1', to: 'unknownToB' },
  ];

  const edgeLabels = buildDisambiguatedTargetLabels(edges, 'edge', nodesById);
  assert.equal(
    edgeLabels.get('edgeDupA'),
    '공학관 연결 통로 (제1공학관 1층 출입구 → 제2공학관 2층 출입구)',
  );
  assert.equal(
    edgeLabels.get('edgeDupB'),
    '공학관 연결 통로 (제1공학관 4층 출입구 → 제2공학관 4층 출입구)',
  );
  assert.equal(edgeLabels.get('edgeUnique'), '제1공학관 4층 복도');
  assert.equal(edgeLabels.get('edgeMissingA'), '미확인 연결 통로');
  assert.equal(edgeLabels.get('edgeMissingB'), '미확인 연결 통로');

  for (const label of edgeLabels.values()) {
    assert.doesNotMatch(label, /edgeDup|edgeUnique|edgeMissing|unknownFrom|unknownTo|eng1F|eng2F/);
  }

  const nodeLabels = buildDisambiguatedTargetLabels(nodes, 'node', nodesById);
  assert.equal(nodeLabels.get('eng1F1'), '제1공학관 1층 출입구');
  assert.equal(nodeLabels.get('eng2F4'), '제2공학관 4층 출입구');
});
