import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildAlternativeComparePayload,
  formatActiveRouteStairSummary,
  formatAlternativeStairBadge,
  hasAlternativeRequest,
  normalizeAlternativesResponse,
} from '../src/alternatives.js';
import {
  formatDurationLabel,
  formatIndoorRatioPercent,
  normalizeBriefing,
  shouldRequestEnrichedBriefing,
} from '../src/briefing.js';
import { buildPortals } from '../src/portals.js';
import {
  extractBypassedReasons,
  formatKstDepartureAt,
  resolveRestrictionTargetLabel,
  scheduleStatusMessage,
  summarizeScheduleStatus,
} from '../src/schedule.js';

test('R9 STEP 06/11: strict stair-free route with unknown schedule and metrics avoids fabricated values', () => {
  const nodes = [
    { id: 'dentalJc', name: '치과대학 분기점', kind: 'outdoorPath' },
    { id: 'engineering1EntranceF1', buildingId: 'engineering1', floor: 1, kind: 'entrance' },
    { id: 'engineering1F1Hall', buildingId: 'engineering1', floor: 1, kind: 'hall' },
    { id: 'engineering1Elevator', buildingId: 'engineering1', kind: 'elevator' },
    { id: 'engineering1F4Hall', buildingId: 'engineering1', floor: 4, kind: 'hall' },
    { id: 'engineering1EntranceF4', buildingId: 'engineering1', floor: 4, kind: 'entrance' },
    { id: 'bearStatue', name: '곰상(평화의광장)', kind: 'outdoorPath' },
  ];
  const edges = [
    { id: 'e1', from: 'dentalJc', to: 'engineering1EntranceF1', kind: 'outdoorPath', condition: 'flat', schedule_status: 'unknown' },
    { id: 'engineering1F1HallToEntrance', from: 'engineering1EntranceF1', to: 'engineering1F1Hall', kind: 'indoorPath', condition: 'flat', schedule_status: 'unknown' },
    { id: 'engineering1F1HallToElevator', from: 'engineering1F1Hall', to: 'engineering1Elevator', kind: 'indoorPath', condition: 'elevator', schedule_status: 'unknown' },
    { id: 'engineering1F4HallToElevator', from: 'engineering1Elevator', to: 'engineering1F4Hall', kind: 'indoorPath', condition: 'elevator', schedule_status: 'unknown' },
    { id: 'engineering1F4HallToEntrance', from: 'engineering1F4Hall', to: 'engineering1EntranceF4', kind: 'indoorPath', condition: 'flat', schedule_status: 'unknown' },
    { id: 'e2', from: 'engineering1EntranceF4', to: 'bearStatue', kind: 'outdoorPath', condition: 'slope', schedule_status: 'unknown' },
  ];
  const route = {
    status: 'ok',
    bypassed_reasons: [],
    metrics: {
      distance_m: null,
      indoor_distance_m: null,
      indoor_ratio: null,
      duration_seconds: null,
      stair_sections: 0,
      stairs_count: 0,
    },
    briefing: {
      lines: [
        '계단이 없는 경로예요.',
        '제1공학관 엘리베이터를 타고 1층에서 4층으로 올라가요.',
      ],
      source: 'fallback',
      token: null,
    },
    nodes,
    edges,
  };

  assert.equal(summarizeScheduleStatus(route.edges), 'unknown');
  assert.equal(scheduleStatusMessage(summarizeScheduleStatus(route.edges)), '운영시간 미확인');
  assert.deepEqual(extractBypassedReasons(route.bypassed_reasons, []), []);
  assert.equal(formatIndoorRatioPercent(route.metrics.indoor_ratio), null);
  assert.equal(formatDurationLabel(route.metrics.duration_seconds), null);
  assert.equal(formatActiveRouteStairSummary(route, null), null);

  const briefing = normalizeBriefing(route.briefing);
  assert.equal(briefing?.lines.length, 2);
  assert.equal(shouldRequestEnrichedBriefing(briefing), false);

  const [eng1] = buildPortals(nodes, edges);
  assert.equal(eng1.buildingId, 'engineering1');
  assert.equal(eng1.entryFloor, 1);
  assert.equal(eng1.exitFloor, 4);
  assert.equal(eng1.via, 'elevator');
});

test('R9 STEP 06/11: engineering1 4F exclusion detours via 2F and handles mixed vs open schedule status', () => {
  const nodes = [
    { id: 'engineering1EntranceF1', buildingId: 'engineering1', floor: 1, kind: 'entrance' },
    { id: 'engineering1F1Hall', buildingId: 'engineering1', floor: 1, kind: 'hall' },
    { id: 'engineering1Elevator', buildingId: 'engineering1', kind: 'elevator' },
    { id: 'engineering1F2Hall', buildingId: 'engineering1', floor: 2, kind: 'hall' },
    { id: 'engineering1EntranceF2', buildingId: 'engineering1', floor: 2, kind: 'entrance' },
  ];
  const edges = [
    { id: 'engineering1F1HallToEntrance', from: 'engineering1EntranceF1', to: 'engineering1F1Hall', kind: 'indoorPath', condition: 'flat', schedule_status: 'open' },
    { id: 'engineering1F1HallToElevator', from: 'engineering1F1Hall', to: 'engineering1Elevator', kind: 'indoorPath', condition: 'elevator', schedule_status: 'unknown' },
    { id: 'engineering1F2HallToElevator', from: 'engineering1Elevator', to: 'engineering1F2Hall', kind: 'indoorPath', condition: 'elevator', schedule_status: 'unknown' },
    { id: 'engineering1F2HallToEntrance', from: 'engineering1F2Hall', to: 'engineering1EntranceF2', kind: 'indoorPath', condition: 'flat', schedule_status: 'open' },
  ];
  const bypassed = [
    {
      target_type: 'edge',
      target_id: 'engineering1F4HallToEntrance',
      reason: '사용자 제외',
      expires_at: null,
    },
  ];
  const targetNames = { engineering1F4HallToEntrance: '제1공학관 4층 복도-출입구' };

  const reasons = extractBypassedReasons(bypassed, []);
  assert.equal(reasons.length, 1);
  assert.equal(resolveRestrictionTargetLabel(reasons[0], targetNames), '제1공학관 4층 복도-출입구');

  const [eng1] = buildPortals(nodes, edges);
  assert.equal(eng1.entryFloor, 1);
  assert.equal(eng1.exitFloor, 2);

  // Mixed open + unknown stays unknown; only all-open reports open
  assert.equal(formatKstDepartureAt('2026-12-18T22:00'), '2026-12-18T22:00:00+09:00');
  assert.equal(summarizeScheduleStatus(edges), 'unknown');
  assert.equal(scheduleStatusMessage(summarizeScheduleStatus(edges)), '운영시간 미확인');

  const allOpen = edges.map((e) => ({ ...e, schedule_status: 'open' }));
  assert.equal(summarizeScheduleStatus(allOpen), 'open');
  assert.equal(scheduleStatusMessage(summarizeScheduleStatus(allOpen)), '선택한 시각 기준 운영 중');
});

test('R9 STEP 12/11/06: bearStatue -> libraryEntranceF3 comparison preserves unknown step counts without auto-selecting', () => {
  const strictNoRoute = {
    status: 'no_route',
    nodes: [],
    edges: [],
    alternative_request: {
      departure_at: null,
      start_node_id: 'bearStatue',
      end_node_id: 'libraryEntranceF3',
      metric: 'cost',
      excluded_edge_ids: [],
      exclude_kinds: [],
      exclude_conditions: ['stair'],
      allow_exceptions: false,
    },
  };

  assert.equal(hasAlternativeRequest(strictNoRoute), true);
  const payload = buildAlternativeComparePayload(strictNoRoute.alternative_request);
  assert.equal(payload.compare_alternatives, true);
  assert.equal(payload.allow_exceptions, false);

  const candidateRoute = {
    status: 'ok',
    nodes: [
      { id: 'bearStatue', kind: 'outdoorPath' },
      { id: 'libraryEntranceF3', kind: 'entrance' },
    ],
    edges: [
      { id: 'libraryEntranceF3ToHyeDangLibraryJc', from: 'bearStatue', to: 'libraryEntranceF3', kind: 'outdoorPath', condition: 'stair', schedule_status: 'unknown', is_exception: true },
    ],
    metrics: {
      distance_m: null,
      indoor_distance_m: null,
      indoor_ratio: null,
      duration_seconds: null,
      stair_sections: 1,
      stairs_count: null,
    },
    briefing: {
      lines: [
        '계단 구간 1개가 있어요.',
        '법학관/대학원동 엘리베이터를 타고 3층에서 1층으로 내려가요.',
      ],
      source: 'fallback',
      token: null,
    },
  };

  const normalized = normalizeAlternativesResponse({
    status: 'no_route',
    nodes: [],
    edges: [],
    alternatives: [
      { kind: 'min_stairs', label: '최소 계단 구간', includes_stairs: true, route: candidateRoute },
    ],
  });

  assert.equal(normalized.kind, 'alternatives');
  assert.equal(normalized.route, null);
  assert.equal(normalized.alternatives.length, 1);

  const [candidate] = normalized.alternatives;
  assert.equal(formatAlternativeStairBadge(candidate), '계단 포함 · 1개 구간');
  assert.equal(formatActiveRouteStairSummary(candidate.route, candidate), '계단 1구간 포함 (단수 미확인)');
  assert.equal(summarizeScheduleStatus(candidate.route.edges), 'unknown');
  assert.equal(formatIndoorRatioPercent(candidate.route.metrics.indoor_ratio), null);
  assert.equal(formatDurationLabel(candidate.route.metrics.duration_seconds), null);
  assert.equal(normalizeBriefing(candidate.route.briefing)?.lines.length, 2);
});

test('R9 synthetic fixtures: measured metrics and stair-count boundaries format cleanly', () => {
  assert.equal(formatIndoorRatioPercent(0), '0%');
  assert.equal(formatIndoorRatioPercent(0.65), '65%');
  assert.equal(formatIndoorRatioPercent(1), '100%');
  assert.equal(formatIndoorRatioPercent(-0.01), null);
  assert.equal(formatIndoorRatioPercent(1.01), null);

  assert.equal(formatDurationLabel(0), '0초');
  assert.equal(formatDurationLabel(60), '1분');
  assert.equal(formatDurationLabel(90), '1분 30초');
  assert.equal(formatDurationLabel(Number.POSITIVE_INFINITY), null);

  const measuredStairRoute = {
    status: 'ok',
    edges: [{ id: 's1', condition: 'stair' }],
    metrics: { stair_sections: 1, stairs_count: 14 },
  };
  assert.equal(
    formatAlternativeStairBadge({ includes_stairs: true, route: measuredStairRoute }),
    '계단 포함 · 14단',
  );
  assert.equal(
    formatActiveRouteStairSummary(measuredStairRoute, {
      kind: 'min_stairs',
      label: '최소 계단',
      includes_stairs: true,
    }),
    '계단 1구간 포함 (14단)',
  );

  const zeroStepStairRoute = {
    exclude_conditions: ['stair'],
    status: 'ok',
    edges: [{ id: 's1', condition: 'stair' }],
    metrics: { stair_sections: 1, stairs_count: 0 },
  };
  assert.equal(
    formatAlternativeStairBadge({ includes_stairs: true, route: zeroStepStairRoute }),
    '계단 포함 · 1개 구간',
  );
  assert.equal(
    formatActiveRouteStairSummary(zeroStepStairRoute, null),
    '계단 1구간 포함 (단수 미확인)',
  );

  const missingMetricsStairRoute = {
    exclude_conditions: ['stair'],
    status: 'ok',
    edges: [{ id: 's1', condition: 'stair' }, { id: 'f1', condition: 'flat' }],
  };
  assert.equal(
    formatActiveRouteStairSummary(missingMetricsStairRoute, null),
    '계단 1구간 포함 (단수 미확인)',
  );
});
