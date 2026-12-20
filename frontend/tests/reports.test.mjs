import test from 'node:test';
import assert from 'node:assert/strict';

import {
  applyResolvedReports,
  blockAffectsRoute,
  blockKey,
  buildBuildingAnchors,
  buildDisambiguatedTargetLabels,
  filterActiveBlocks,
  filterAdvisoryReports,
  filterResolvedReports,
  filterRetainedReports,
  filterUnresolvedReports,
  findRelevantNewBlocks,
  formatExpiryTimeKst,
  formatKstClock,
  getBlockTrackingId,
  getNextExpiryDelayMs,
  getReportPhase,
  getReportRetainedUntilMs,
  groupBlockMarkers,
  hasDuplicateActiveReport,
  isBlockActive,
  isReportRetained,
  mergeReportIntoBlocks,
  REPORT_RETENTION_HOURS,
  REPORT_TTL_HOURS,
  resolveBlockMarker,
} from '../src/reports.js';
import {
  fetchActiveBlocks,
  ReportApiError,
  resolveReport,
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
    ['rep-edge', 'rep-1'],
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

test('24h report lifecycle: phases, legacy fallback, filters, re-report merge, resolve, and next expiry delay', () => {
  assert.equal(REPORT_TTL_HOURS, 2);
  assert.equal(REPORT_RETENTION_HOURS, 24);

  const now = Date.parse('2026-12-17T06:00:00Z');
  const activeRep = {
    id: 'rep-active',
    target_type: 'node',
    target_id: 'engineering1Elevator',
    reason: '고장',
    reported_at: '2026-12-17T05:30:00Z',
    expires_at: '2026-12-17T07:30:00Z',
    retained_until: '2026-12-18T05:30:00Z',
    resolved_at: null,
    status: 'active',
  };
  const advisoryRep = {
    id: 'rep-advisory',
    target_type: 'node',
    target_id: 'bearStatue',
    reason: '공사',
    reported_at: '2026-12-17T02:00:00Z',
    expires_at: '2026-12-17T04:00:00Z',
    retained_until: '2026-12-18T02:00:00Z',
    resolved_at: null,
    status: 'advisory',
  };
  const resolvedRep = {
    id: 'rep-resolved',
    target_type: 'edge',
    target_id: 'edge-1',
    reason: '침수',
    reported_at: '2026-12-17T05:00:00Z',
    expires_at: '2026-12-17T07:00:00Z',
    retained_until: '2026-12-18T05:00:00Z',
    resolved_at: '2026-12-17T05:45:00Z',
    status: 'resolved',
  };
  const expiredRep = {
    id: 'rep-expired',
    target_type: 'node',
    target_id: 'libraryEntranceF1',
    reason: '폐쇄',
    reported_at: '2026-12-15T01:00:00Z',
    expires_at: '2026-12-15T03:00:00Z',
    retained_until: '2026-12-16T01:00:00Z',
    resolved_at: null,
    status: 'advisory',
  };
  const legacyActive = {
    id: 'rep-legacy-active',
    target_type: 'node',
    target_id: 'dentalJc',
    reason: '폐쇄',
    reported_at: '2026-12-17T05:50:00Z',
    expires_at: '2026-12-17T07:50:00Z',
  };
  const legacyExpired = {
    id: 'rep-legacy-expired',
    target_type: 'node',
    target_id: 'dentalJc',
    reason: '공사',
    reported_at: '2026-12-17T01:00:00Z',
    expires_at: '2026-12-17T03:00:00Z',
  };

  assert.equal(getReportPhase(activeRep, now), 'active');
  assert.equal(isBlockActive(activeRep, now), true);
  assert.equal(getReportPhase(advisoryRep, now), 'advisory');
  assert.equal(isBlockActive(advisoryRep, now), false);
  assert.equal(getReportPhase(resolvedRep, now), 'resolved');
  assert.equal(isBlockActive(resolvedRep, now), false);
  assert.equal(getReportPhase(expiredRep, now), 'expired');
  assert.equal(isReportRetained(expiredRep, now), false);

  // Legacy reports without retained_until fall back to expires_at
  assert.equal(getReportRetainedUntilMs(legacyActive), Date.parse(legacyActive.expires_at));
  assert.equal(getReportPhase(legacyActive, now), 'active');
  assert.equal(getReportPhase(legacyExpired, now), 'expired');

  const all = [advisoryRep, expiredRep, resolvedRep, activeRep, legacyActive, legacyExpired];
  const retained = filterRetainedReports(all, now);
  assert.deepEqual(
    retained.map((r) => r.id),
    ['rep-legacy-active', 'rep-active', 'rep-resolved', 'rep-advisory'],
  );
  assert.deepEqual(
    filterActiveBlocks(all, now).map((r) => r.id),
    ['rep-legacy-active', 'rep-active'],
  );
  assert.deepEqual(
    filterAdvisoryReports(all, now).map((r) => r.id),
    ['rep-advisory'],
  );
  assert.deepEqual(
    filterResolvedReports(all, now).map((r) => r.id),
    ['rep-resolved'],
  );
  assert.deepEqual(
    filterUnresolvedReports(all, now).map((r) => r.id),
    ['rep-legacy-active', 'rep-active', 'rep-advisory'],
  );

  // Re-report supersedes advisory / resolved record with same blockKey
  const reReportedAdvisory = {
    id: 'rep-advisory-re',
    target_type: 'node',
    target_id: 'bearStatue',
    reason: '공사',
    reported_at: '2026-12-17T05:55:00Z',
    expires_at: '2026-12-17T07:55:00Z',
    retained_until: '2026-12-18T05:55:00Z',
    resolved_at: null,
    status: 'active',
  };
  const afterReReport = mergeReportIntoBlocks(retained, reReportedAdvisory, now);
  assert.equal(afterReReport.some((r) => r.id === 'rep-advisory'), false);
  assert.equal(afterReReport.find((r) => r.id === 'rep-advisory-re')?.phase, 'active');

  // applyResolvedReports transitions matching record to resolved immediately
  const resolvedUpdate = {
    ...activeRep,
    resolved_at: '2026-12-17T06:00:00Z',
    status: 'resolved',
  };
  const afterResolve = applyResolvedReports(retained, [resolvedUpdate], now);
  assert.equal(afterResolve.find((r) => r.id === 'rep-active')?.phase, 'resolved');
  assert.equal(filterActiveBlocks(afterResolve, now).some((r) => r.id === 'rep-active'), false);

  // getNextExpiryDelayMs tracks 2h active->advisory cutoff and 24h retained_until purge
  assert.equal(
    getNextExpiryDelayMs([activeRep, advisoryRep], now),
    Date.parse(activeRep.expires_at) - now + 50,
  );
  assert.equal(
    getNextExpiryDelayMs([advisoryRep, resolvedRep], now),
    Date.parse(advisoryRep.retained_until) - now + 50,
  );
  assert.equal(formatKstClock('2026-12-17T05:30:00Z'), '14:30 KST');
});

test('groupBlockMarkers includes active and advisory, marks isAdvisoryOnly, and excludes resolved', () => {
  const now = Date.parse('2026-12-17T06:00:00Z');
  const nodes = [
    {
      id: 'engineering1EntranceF1',
      name: '제1공학관 1층 출입구',
      buildingId: 'engineering1',
      latitude: 37.3204,
      longitude: 127.1262,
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
    {
      id: 'libraryEntranceF1',
      name: '퇴계기념중앙도서관 1층 출입구',
      buildingId: 'library',
      latitude: 37.322,
      longitude: 127.128,
    },
  ];
  const nodesById = Object.fromEntries(nodes.map((n) => [n.id, n]));
  const buildingAnchors = buildBuildingAnchors(nodes);

  const activeBuilding = {
    id: 'm-active',
    target_type: 'node',
    target_id: 'engineering1Elevator',
    reason: '고장',
    reported_at: '2026-12-17T05:30:00Z',
    expires_at: '2026-12-17T07:30:00Z',
    retained_until: '2026-12-18T05:30:00Z',
    resolved_at: null,
    status: 'active',
  };
  const advisoryExact = {
    id: 'm-advisory',
    target_type: 'node',
    target_id: 'bearStatue',
    reason: '공사',
    reported_at: '2026-12-17T02:00:00Z',
    expires_at: '2026-12-17T04:00:00Z',
    retained_until: '2026-12-18T02:00:00Z',
    resolved_at: null,
    status: 'advisory',
  };
  const resolvedExact = {
    id: 'm-resolved',
    target_type: 'node',
    target_id: 'libraryEntranceF1',
    reason: '폐쇄',
    reported_at: '2026-12-17T05:00:00Z',
    expires_at: '2026-12-17T07:00:00Z',
    retained_until: '2026-12-18T05:00:00Z',
    resolved_at: '2026-12-17T05:45:00Z',
    status: 'resolved',
  };

  const { markers } = groupBlockMarkers(
    [activeBuilding, advisoryExact, resolvedExact],
    { nodesById, buildingAnchors },
    now,
  );
  assert.equal(markers.length, 2);

  const activeMarker = markers.find((m) => m.hasActive);
  assert.ok(activeMarker);
  assert.equal(activeMarker.isAdvisoryOnly, false);
  assert.equal(activeMarker.activeCount, 1);
  assert.equal(activeMarker.advisoryCount, 0);

  const advisoryMarker = markers.find((m) => m.isAdvisoryOnly);
  assert.ok(advisoryMarker);
  assert.equal(advisoryMarker.hasActive, false);
  assert.equal(advisoryMarker.advisoryCount, 1);
  assert.equal(advisoryMarker.subLabel, '2시간 경과 · 참고 제보');
  assert.match(advisoryMarker.ariaLabel, /참고 제보 \(자동 제외 종료\)/);
});

test('resolveReport posts to /api/reports/resolve and handles 404/429/503 cleanly', async () => {
  const originalFetch = globalThis.fetch;
  let captured = null;

  try {
    const resolvedPayload = {
      ...ELEVATOR_REPORT,
      retained_until: '2026-12-18T03:00:00Z',
      resolved_at: '2026-12-17T03:35:00Z',
      status: 'resolved',
    };
    globalThis.fetch = async (url, options) => {
      captured = { url, options, body: JSON.parse(options.body) };
      return new Response(JSON.stringify([resolvedPayload]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const res = await resolveReport({
      target_type: 'node',
      target_id: 'engineering1Elevator',
    });
    assert.equal(captured.url, '/api/reports/resolve');
    assert.equal(captured.options.method, 'POST');
    assert.deepEqual(Object.keys(captured.body).sort(), ['target_id', 'target_type']);
    assert.equal(res.length, 1);
    assert.equal(res[0].status, 'resolved');

    // 404 report_not_found
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ detail: { code: 'report_not_found' } }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    await assert.rejects(
      () =>
        resolveReport({
          target_type: 'node',
          target_id: 'engineering1Elevator',
          reason: '고장',
        }),
      (err) =>
        err instanceof ReportApiError &&
        err.status === 404 &&
        err.code === 'report_not_found' &&
        err.message === '이미 해제되었거나 일치하는 제보가 없습니다.',
    );

    // 429 rate limited
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ detail: { code: 'report_rate_limited' } }), {
        status: 429,
        headers: { 'Content-Type': 'application/json' },
      });
    await assert.rejects(
      () => resolveReport({ target_type: 'node', target_id: 'engineering1Elevator' }),
      (err) => err instanceof ReportApiError && err.status === 429 && err.code === 'report_rate_limited',
    );

    // 503 unavailable
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ detail: { code: 'reports_unavailable' } }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      });
    await assert.rejects(
      () => resolveReport({ target_type: 'node', target_id: 'engineering1Elevator' }),
      (err) => err instanceof ReportApiError && err.status === 503 && err.code === 'reports_unavailable',
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
