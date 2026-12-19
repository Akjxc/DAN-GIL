import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRouteSegments } from '../src/routeOverlay.js';
import {
  buildRouteConditionsSnapshot,
  countSegmentSelectedEdges,
  describeSegmentLabel,
  getSegmentEdgeOptions,
  isSegmentSelected,
  isStaleRevision,
  mergeExcludedEdgeIds,
  normalizeEdgeIds,
  resolveChatRouteConditions,
  resolveEdgeDisplayName,
  shouldShowExclusionBar,
  toggleEdgeId,
} from '../src/segmentSelection.js';

const c = (latitude, longitude) => ({ latitude, longitude });

test('pending and applied edge ID helpers separate, toggle, and merge without duplicates', () => {
  assert.deepEqual(normalizeEdgeIds(['e1', ' ', null, 'e1', 'e2']), ['e1', 'e2']);

  let pending = [];
  pending = toggleEdgeId(pending, 'engineering1F4HallToEntrance');
  assert.deepEqual(pending, ['engineering1F4HallToEntrance']);

  pending = toggleEdgeId(pending, 'socialF2HallToEntrance');
  assert.deepEqual(pending, ['engineering1F4HallToEntrance', 'socialF2HallToEntrance']);

  // Toggling again removes it from pending without touching applied
  const applied = ['dentalJcToSocialEntranceF1'];
  pending = toggleEdgeId(pending, 'engineering1F4HallToEntrance');
  assert.deepEqual(pending, ['socialF2HallToEntrance']);
  assert.deepEqual(applied, ['dentalJcToSocialEntranceF1']);

  // Merging applied + pending deduplicates and preserves order
  assert.deepEqual(
    mergeExcludedEdgeIds(applied, ['dentalJcToSocialEntranceF1', 'socialF2HallToEntrance']),
    ['dentalJcToSocialEntranceF1', 'socialF2HallToEntrance'],
  );
});

test('shouldShowExclusionBar only renders when pending or applied exclusions exist', () => {
  assert.equal(shouldShowExclusionBar([], []), false);
  assert.equal(shouldShowExclusionBar(['e1'], []), true);
  assert.equal(shouldShowExclusionBar([], ['e1']), true);
  assert.equal(shouldShowExclusionBar(['e2'], ['e1']), true);
});

test('getSegmentEdgeOptions and describeSegmentLabel expose named actual edges for schematic indoor groups', () => {
  const nodes = [
    { id: 'engineering1EntranceF1', name: '제1공학관 1층 출입구', buildingId: 'engineering1', floor: 1, kind: 'entrance', ...c(37.321122, 127.125936) },
    { id: 'engineering1F1Hall', name: '제1공학관 1층 복도', buildingId: 'engineering1', floor: 1, kind: 'hall' },
    { id: 'engineering1Elevator', name: '제1공학관 엘리베이터', buildingId: 'engineering1', floor: null, kind: 'elevator' },
    { id: 'engineering1F4Hall', name: '제1공학관 4층 복도', buildingId: 'engineering1', floor: 4, kind: 'hall' },
    { id: 'engineering1EntranceF4', name: '제1공학관 4층 출입구', buildingId: 'engineering1', floor: 4, kind: 'entrance', ...c(37.320785, 127.125612) },
  ];
  const edges = [
    { id: 'engineering1F1HallToEntrance', from: 'engineering1EntranceF1', to: 'engineering1F1Hall', kind: 'indoorPath', condition: 'flat' },
    { id: 'engineering1F1HallToElevator', from: 'engineering1F1Hall', to: 'engineering1Elevator', kind: 'indoorPath', condition: 'elevator' },
    { id: 'engineering1F4HallToElevator', from: 'engineering1Elevator', to: 'engineering1F4Hall', kind: 'indoorPath', condition: 'elevator' },
    { id: 'engineering1F4HallToEntrance', from: 'engineering1F4Hall', to: 'engineering1EntranceF4', kind: 'indoorPath', condition: 'flat' },
  ];
  const route = { nodes, edges };
  const segments = buildRouteSegments(nodes, edges);
  assert.equal(segments.length, 1);
  const seg = segments[0];

  const edgeNames = {
    engineering1F4HallToEntrance: '제1공학관 4층 복도-출입구',
  };

  const options = getSegmentEdgeOptions(seg, route, edgeNames);
  assert.equal(options.length, 4);
  assert.equal(options[3].id, 'engineering1F4HallToEntrance');
  assert.equal(options[3].name, '제1공학관 4층 복도-출입구');
  assert.equal(options[3].kindLabel, '실내');
  assert.equal(options[3].conditionLabel, '평지');

  // Fallback uses actual node names when edgeNames does not include the edge
  assert.equal(options[1].id, 'engineering1F1HallToElevator');
  assert.equal(options[1].name, '제1공학관 1층 복도 → 제1공학관 엘리베이터');
  assert.equal(options[1].conditionLabel, '엘리베이터');

  const label = describeSegmentLabel(seg, route, edgeNames);
  assert.match(label, /제1공학관 1F→4F 실내 개략 구간/);
  assert.match(label, /4개 세부 구간/);

  assert.equal(isSegmentSelected(seg, []), false);
  assert.equal(countSegmentSelectedEdges(seg, ['engineering1F4HallToEntrance']), 1);
  assert.equal(isSegmentSelected(seg, ['engineering1F4HallToEntrance']), true);
});

test('resolveEdgeDisplayName prefers edgeNames, then edge.name, then node endpoints, then edge.id', () => {
  assert.equal(
    resolveEdgeDisplayName({ id: 'e1', name: 'Fallback Name' }, { edgeNames: { e1: 'Mapped Name' } }),
    'Mapped Name',
  );
  assert.equal(resolveEdgeDisplayName({ id: 'e1', name: 'Inline Name' }), 'Inline Name');
  assert.equal(
    resolveEdgeDisplayName(
      { id: 'e1', from: 'a', to: 'b' },
      { routeNames: { a: { id: 'a', name: '출발' }, b: { id: 'b', name: '도착' } } },
    ),
    '출발 → 도착',
  );
  assert.equal(resolveEdgeDisplayName({ id: 'e1' }), 'e1');
});

test('route condition snapshots preserve original conditions for reset across direct and chat routes', () => {
  const direct = buildRouteConditionsSnapshot({
    start: 'dentalJc',
    end: 'bearStatue',
    mode: 'accessible',
    departure: '2026-12-18T10:00',
    departureAt: '2026-12-18T10:00:00+09:00',
  });
  assert.deepEqual(direct, {
    start: 'dentalJc',
    end: 'bearStatue',
    mode: 'accessible',
    indoorAvoidStairs: false,
    avoid: true,
    departure: '2026-12-18T10:00',
    departureAt: '2026-12-18T10:00:00+09:00',
  });

  const chatShortest = resolveChatRouteConditions(
    {
      metric: 'distance',
      nodes: [{ id: 'dentalJc' }, { id: 'bearStatue' }],
      edges: [{ id: 'e1', condition: 'stair' }],
    },
    direct,
  );
  assert.equal(chatShortest.mode, 'shortest');
  assert.equal(chatShortest.avoid, false);
  assert.equal(chatShortest.departureAt, '2026-12-18T10:00:00+09:00');

  const chatAccessible = resolveChatRouteConditions(
    {
      metric: 'cost',
      nodes: [{ id: 'dentalJc' }, { id: 'bearStatue' }],
      edges: [{ id: 'e1', condition: 'flat' }],
    },
    { mode: 'shortest', avoid: false },
  );
  assert.equal(chatAccessible.mode, 'accessible');
  assert.equal(chatAccessible.avoid, true);
});

test('isStaleRevision identifies superseded responses', () => {
  assert.equal(isStaleRevision(3, 3), false);
  assert.equal(isStaleRevision(2, 3), true);
});

test('resolveChatRouteConditions does not assume every cost route is stair-free and preserves explicit strict retry', () => {
  // Cost route with stairs and non-strict fallback must NOT be treated as stair-free
  const costWithStairs = resolveChatRouteConditions(
    {
      metric: 'cost',
      nodes: [{ id: 'bearStatue' }, { id: 'libraryEntranceF3' }],
      edges: [{ id: 'eStair', condition: 'stair' }],
    },
    { mode: 'shortest', avoid: false },
  );
  assert.equal(costWithStairs.mode, 'shortest');
  assert.equal(costWithStairs.avoid, false);
  assert.equal(costWithStairs.retryMode, 'cost');

  // Cost route with stairs when fallback was explicitly strict preserves strict retry filter
  const costWithStairsStrictFallback = resolveChatRouteConditions(
    {
      metric: 'cost',
      nodes: [{ id: 'bearStatue' }, { id: 'libraryEntranceF3' }],
      edges: [{ id: 'eStair', condition: 'stair' }],
    },
    { mode: 'accessible', avoid: true },
  );
  assert.equal(costWithStairsStrictFallback.mode, 'accessible');
  assert.equal(costWithStairsStrictFallback.avoid, true);

  // Explicit exclude_conditions: [] overrides stair-free assumption
  const costExplicitNoExclude = resolveChatRouteConditions(
    {
      metric: 'cost',
      exclude_conditions: [],
      nodes: [{ id: 'a' }, { id: 'b' }],
      edges: [{ id: 'e1', condition: 'flat' }],
    },
    { mode: 'accessible', avoid: true },
  );
  assert.equal(costExplicitNoExclude.mode, 'shortest');
  assert.equal(costExplicitNoExclude.avoid, false);
});
