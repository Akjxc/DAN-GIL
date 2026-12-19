import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildEligibleStartNodes,
  classifyGeolocationError,
  createLocationController,
  detectCurrentLocationChatIntent,
  formatChatLocationFailureMessage,
  GEOLOCATION_ERROR_CODES,
  haversineDistanceM,
  mapLocationToStartNode,
  MAX_CAMPUS_DISTANCE_M,
  MAX_LOCATION_ACCURACY_M,
  normalizeGeolocationPosition,
  normalizeHeading,
} from '../src/location.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(__dirname, '../../data');

function loadRealCampusGraph() {
  const files = fs.readdirSync(dataDir).filter((f) => f.endsWith('.json'));
  const nodesMap = new Map();
  const edgesMap = new Map();
  for (const file of files) {
    const json = JSON.parse(fs.readFileSync(path.join(dataDir, file), 'utf8'));
    for (const node of json.nodes || []) {
      if (!node?.id) continue;
      nodesMap.set(node.id, { ...nodesMap.get(node.id), ...node });
    }
    for (const edge of json.edges || []) {
      if (!edge?.id || edgesMap.has(edge.id)) continue;
      edgesMap.set(edge.id, edge);
    }
  }
  return {
    nodes: Array.from(nodesMap.values()),
    nodesById: Object.fromEntries(nodesMap.entries()),
    edges: Array.from(edgesMap.values()),
  };
}

function createFakeGeolocation({ startId = 0 } = {}) {
  let nextId = startId;
  const activeWatches = new Map();
  const clearedIds = [];
  const calls = { watchPosition: 0, clearWatch: 0 };

  const geolocation = {
    watchPosition(success, error, options) {
      calls.watchPosition += 1;
      const id = nextId++;
      activeWatches.set(id, { success, error, options });
      return id;
    },
    clearWatch(id) {
      calls.clearWatch += 1;
      clearedIds.push(id);
      activeWatches.delete(id);
    },
  };

  return {
    geolocation,
    activeWatches,
    clearedIds,
    calls,
    emitPosition(id, position) {
      activeWatches.get(id)?.success(position);
    },
    emitError(id, err) {
      activeWatches.get(id)?.error(err);
    },
  };
}

test('normalizeHeading treats 0 (North) as valid and rejects null, NaN, and out-of-range values', () => {
  assert.equal(normalizeHeading(0), 0);
  assert.equal(normalizeHeading(360), 0);
  assert.equal(normalizeHeading(90.5), 90.5);
  assert.equal(normalizeHeading(270), 270);

  assert.equal(normalizeHeading(null), null);
  assert.equal(normalizeHeading(undefined), null);
  assert.equal(normalizeHeading(Number.NaN), null);
  assert.equal(normalizeHeading(-0.1), null);
  assert.equal(normalizeHeading(360.1), null);
  assert.equal(normalizeHeading(Number.POSITIVE_INFINITY), null);
  assert.equal(normalizeHeading('0'), null);

  const normalizedZero = normalizeGeolocationPosition({
    coords: { latitude: 37.321, longitude: 127.127, accuracy: 12, heading: 0 },
    timestamp: 1000,
  });
  assert.equal(normalizedZero.heading, 0);

  const normalizedNull = normalizeGeolocationPosition({
    coords: { latitude: 37.321, longitude: 127.127, accuracy: 12, heading: null },
    timestamp: 1000,
  });
  assert.equal(normalizedNull.heading, null);
});

test('full eligible graph includes outdoor junctions omitted from endpoints_only and intersects with serverPlaceIds', () => {
  const { nodes, nodesById, edges } = loadRealCampusGraph();
  const eligible = buildEligibleStartNodes(nodes);
  assert.equal(eligible.length, 54);
  assert.ok(eligible.some((n) => n.id === 'mainGateJc'), 'outdoor junction mainGateJc should be eligible');

  // If serverPlaceIds excludes a node, buildEligibleStartNodes must respect API eligibility.
  const restrictedIds = new Set(nodes.map((n) => n.id).filter((id) => id !== 'mainGateJc'));
  const restrictedEligible = buildEligibleStartNodes(nodes, restrictedIds);
  assert.equal(restrictedEligible.length, 53);
  assert.ok(!restrictedEligible.some((n) => n.id === 'mainGateJc'));

  // Position right on mainGateJc maps to mainGateJc when full server graph is eligible.
  const jc = nodesById.mainGateJc;
  const mapped = mapLocationToStartNode(
    { coords: { latitude: jc.latitude, longitude: jc.longitude, accuracy: 10, heading: 0 } },
    { nodes, edges, serverPlaceIds: new Set(nodes.map((n) => n.id)) },
  );
  assert.equal(mapped.status, 'ok');
  assert.equal(mapped.node.id, 'mainGateJc');
  assert.equal(mapped.distanceM, 0);
  assert.equal(mapped.requiresManualSelection, false);
});

test('low accuracy and out-of-campus positions fall back to manual selection', () => {
  const { nodes, edges } = loadRealCampusGraph();
  const bear = nodes.find((n) => n.id === 'bearStatue');

  const lowAcc = mapLocationToStartNode(
    { coords: { latitude: bear.latitude, longitude: bear.longitude, accuracy: MAX_LOCATION_ACCURACY_M + 30, heading: null } },
    { nodes, edges },
  );
  assert.equal(lowAcc.status, 'low_accuracy');
  assert.equal(lowAcc.node, null);
  assert.equal(lowAcc.requiresManualSelection, true);

  const nullAcc = mapLocationToStartNode(
    { coords: { latitude: bear.latitude, longitude: bear.longitude, accuracy: null, heading: null } },
    { nodes, edges },
  );
  assert.equal(nullAcc.status, 'low_accuracy');
  assert.equal(nullAcc.requiresManualSelection, true);

  // Seoul City Hall is well outside Dankook Jukjeon campus (> 250m)
  const outside = mapLocationToStartNode(
    { coords: { latitude: 37.5665, longitude: 126.978, accuracy: 15, heading: 90 } },
    { nodes, edges },
  );
  assert.equal(outside.status, 'out_of_campus');
  assert.equal(outside.node, null);
  assert.equal(outside.requiresManualSelection, true);
  assert.ok(outside.distanceM > MAX_CAMPUS_DISTANCE_M);
});

test('skips globally blocked nearest entrance and respects block expiry', () => {
  const { nodes, nodesById, edges } = loadRealCampusGraph();
  const eng1F1 = nodesById.engineering1EntranceF1;
  const nowMs = Date.parse('2026-12-18T06:00:00Z');

  const activeBlock = {
    id: 'rep-1',
    target_type: 'node',
    target_id: 'engineering1EntranceF1',
    reason: '폐쇄',
    reported_at: '2026-12-18T05:30:00Z',
    expires_at: '2026-12-18T07:30:00Z',
  };

  const mappedBlocked = mapLocationToStartNode(
    { coords: { latitude: eng1F1.latitude, longitude: eng1F1.longitude, accuracy: 12, heading: 45 } },
    { nodes, edges, activeBlocks: [activeBlock], nowMs },
  );
  assert.equal(mappedBlocked.status, 'ok');
  assert.notEqual(mappedBlocked.node.id, 'engineering1EntranceF1');
  assert.equal(mappedBlocked.skippedBlockedNodes.length, 1);
  assert.equal(mappedBlocked.skippedBlockedNodes[0].node.id, 'engineering1EntranceF1');
  assert.equal(mappedBlocked.skippedBlockedNodes[0].reason, '폐쇄');

  // Once expired, the nearest entrance is eligible again.
  const expiredNowMs = Date.parse('2026-12-18T08:00:00Z');
  const mappedAfterExpiry = mapLocationToStartNode(
    { coords: { latitude: eng1F1.latitude, longitude: eng1F1.longitude, accuracy: 12, heading: 45 } },
    { nodes, edges, activeBlocks: [activeBlock], nowMs: expiredNowMs },
  );
  assert.equal(mappedAfterExpiry.status, 'ok');
  assert.equal(mappedAfterExpiry.node.id, 'engineering1EntranceF1');
  assert.equal(mappedAfterExpiry.skippedBlockedNodes.length, 0);
});

test('skips node when all incident edges are blocked globally or via private exclusions', () => {
  const { nodes, nodesById, edges } = loadRealCampusGraph();
  const eng1F1 = nodesById.engineering1EntranceF1;
  const incidentEdgeIds = edges
    .filter((e) => e.from === 'engineering1EntranceF1' || e.to === 'engineering1EntranceF1')
    .map((e) => e.id);
  assert.ok(incidentEdgeIds.length > 0);

  // 1) All incident edges blocked by private exclusions
  const privateSkipped = mapLocationToStartNode(
    { coords: { latitude: eng1F1.latitude, longitude: eng1F1.longitude, accuracy: 10, heading: 0 } },
    { nodes, edges, excludedEdgeIds: incidentEdgeIds },
  );
  assert.equal(privateSkipped.status, 'ok');
  assert.notEqual(privateSkipped.node.id, 'engineering1EntranceF1');
  assert.equal(privateSkipped.skippedBlockedNodes[0].node.id, 'engineering1EntranceF1');
  assert.equal(privateSkipped.skippedBlockedNodes[0].source, 'private_exclusion');

  // 2) Only one of multiple incident edges excluded -> node still usable if it has >= 2 incident edges
  if (incidentEdgeIds.length >= 2) {
    const partiallyExcluded = mapLocationToStartNode(
      { coords: { latitude: eng1F1.latitude, longitude: eng1F1.longitude, accuracy: 10, heading: 0 } },
      { nodes, edges, excludedEdgeIds: [incidentEdgeIds[0]] },
    );
    assert.equal(partiallyExcluded.status, 'ok');
    assert.equal(partiallyExcluded.node.id, 'engineering1EntranceF1');
  }

  // 3) All incident edges blocked by active global edge reports
  const nowMs = Date.parse('2026-12-18T06:00:00Z');
  const edgeBlocks = incidentEdgeIds.map((id, idx) => ({
    id: `eb-${idx}`,
    target_type: 'edge',
    target_id: id,
    reason: '공사',
    expires_at: '2026-12-18T08:00:00Z',
  }));
  const globalEdgeSkipped = mapLocationToStartNode(
    { coords: { latitude: eng1F1.latitude, longitude: eng1F1.longitude, accuracy: 10, heading: null } },
    { nodes, edges, activeBlocks: edgeBlocks, nowMs },
  );
  assert.equal(globalEdgeSkipped.status, 'ok');
  assert.notEqual(globalEdgeSkipped.node.id, 'engineering1EntranceF1');
  assert.equal(globalEdgeSkipped.skippedBlockedNodes[0].source, 'global_edge');
  assert.equal(globalEdgeSkipped.skippedBlockedNodes[0].reason, '공사');

  // 4) All nodes blocked -> no_available_node + manual fallback
  const tinyNodes = [
    { id: 'n1', name: '출입구 A', kind: 'entrance', latitude: 37.321, longitude: 127.127 },
    { id: 'n2', name: '출입구 B', kind: 'entrance', latitude: 37.3211, longitude: 127.1271 },
  ];
  const allBlocked = mapLocationToStartNode(
    { coords: { latitude: 37.321, longitude: 127.127, accuracy: 10, heading: null } },
    {
      nodes: tinyNodes,
      activeBlocks: [
        { id: 'b1', target_type: 'node', target_id: 'n1', reason: '폐쇄', expires_at: '2026-12-18T08:00:00Z' },
        { id: 'b2', target_type: 'node', target_id: 'n2', reason: '폐쇄', expires_at: '2026-12-18T08:00:00Z' },
      ],
      nowMs,
    },
  );
  assert.equal(allBlocked.status, 'no_available_node');
  assert.equal(allBlocked.requiresManualSelection, true);
  assert.equal(allBlocked.skippedBlockedNodes.length, 2);
});

test('controller enforces explicit consent, watchId=0 clearWatch, permission denial, and ignores updates after stop', () => {
  const fake = createFakeGeolocation({ startId: 0 });
  const updates = [];
  const errors = [];

  const controller = createLocationController({
    geolocation: fake.geolocation,
    onUpdate: (pos) => updates.push(pos),
    onError: (err) => errors.push(err),
  });

  // Explicit consent: no watchPosition on creation
  assert.equal(fake.calls.watchPosition, 0);
  assert.equal(controller.isTracking(), false);

  // Start tracking -> watchId is 0
  assert.equal(controller.startTracking(), true);
  assert.equal(fake.calls.watchPosition, 1);
  assert.equal(controller.getActiveWatchId(), 0);
  assert.equal(controller.isTracking(), true);

  // Keep reference to the raw callback to simulate a late browser callback after clearWatch
  const rawSuccess = fake.activeWatches.get(0).success;

  fake.emitPosition(0, {
    coords: { latitude: 37.3212, longitude: 127.1275, accuracy: 8, heading: 0 },
    timestamp: 1001,
  });
  assert.equal(updates.length, 1);
  assert.equal(updates[0].heading, 0);

  // Stop tracking -> clearWatch(0) must be called and late updates ignored
  controller.stopTracking();
  assert.equal(controller.isTracking(), false);
  assert.deepEqual(fake.clearedIds, [0]);
  assert.equal(fake.activeWatches.size, 0);

  rawSuccess({
    coords: { latitude: 37.322, longitude: 127.128, accuracy: 5, heading: 90 },
    timestamp: 1002,
  });
  assert.equal(updates.length, 1, 'late callback after stopTracking must not emit updates');

  // Permission denied stops tracking and clears watch
  assert.equal(controller.startTracking(), true);
  const secondId = controller.getActiveWatchId();
  assert.equal(secondId, 1);
  fake.emitError(secondId, { code: GEOLOCATION_ERROR_CODES.PERMISSION_DENIED });
  assert.equal(controller.isTracking(), false);
  assert.deepEqual(fake.clearedIds, [0, 1]);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, 'permission_denied');

  controller.dispose();
});

test('one-shot requestSingleFix pairs watchPosition with immediate clearWatch (async and sync) without starting tracking', async () => {
  const fake = createFakeGeolocation({ startId: 0 });
  const controller = createLocationController({ geolocation: fake.geolocation });

  const promise = controller.requestSingleFix({ timeoutMs: 500 });
  assert.equal(controller.isTracking(), false, 'one-shot must not enable continuous tracking');
  assert.equal(fake.calls.watchPosition, 1);
  assert.equal(fake.activeWatches.size, 1);

  fake.emitPosition(0, {
    coords: { latitude: 37.321, longitude: 127.127, accuracy: 15, heading: null },
    timestamp: 2000,
  });
  const result = await promise;
  assert.equal(result.ok, true);
  assert.equal(result.position.heading, null);
  assert.deepEqual(fake.clearedIds, [0]);
  assert.equal(fake.activeWatches.size, 0);

  // Synchronous callback inside watchPosition must still call clearWatch
  const syncCleared = [];
  const syncGeo = {
    watchPosition(success) {
      success({ coords: { latitude: 37.321, longitude: 127.127, accuracy: 10, heading: 0 }, timestamp: 3000 });
      return 42;
    },
    clearWatch(id) {
      syncCleared.push(id);
    },
  };
  const syncController = createLocationController({ geolocation: syncGeo });
  const syncResult = await syncController.requestSingleFix({ timeoutMs: 500 });
  assert.equal(syncResult.ok, true);
  assert.equal(syncResult.position.heading, 0);
  assert.deepEqual(syncCleared, [42]);
  syncController.dispose();
});

test('classifyGeolocationError and haversineDistanceM handle edge cases cleanly', () => {
  assert.equal(classifyGeolocationError({ code: 1 }).code, 'permission_denied');
  assert.equal(classifyGeolocationError({ code: 2 }).code, 'position_unavailable');
  assert.equal(classifyGeolocationError({ code: 3 }).code, 'timeout');
  assert.equal(classifyGeolocationError({ code: 'unsupported' }).code, 'unsupported');

  const d = haversineDistanceM(37.321, 127.127, 37.321, 127.127);
  assert.equal(d, 0);
  assert.equal(haversineDistanceM(Number.NaN, 127.127, 37.321, 127.127), Number.POSITIVE_INFINITY);
});

test('detectCurrentLocationChatIntent matches explicit current-location queries and excludes reports and non-matching text', () => {
  const positiveCases = [
    '여기서 곰상까지 계단 없이',
    '여기에서 1공까지',
    '여기 출발 도서관',
    '여기부터 인문관까지',
    '현위치에서 곰상까지',
    '현 위치에서 1공까지',
    '현재위치에서 도서관까지',
    '현재 위치에서 곰상까지',
    '내 위치에서 1공까지',
    '내위치에서 곰상까지',
    '지금 위치에서 도서관까지',
    '지금 여기에서 곰상까지',
    '지금 있는 곳에서 1공까지',
    '지금있는곳에서 곰상까지',
    '  여기서   곰상까지  ',
    // Mixed obstacle + navigation intent should still trigger current-location lookup
    '여기서 공사 중인데 곰상까지 어떻게 가?',
    '내 위치 앞 엘리베이터 고장인데 도서관 가는 길 알려줘',
    '지금 여기 통제됐는데 1공까지 우회 경로 안내해줘',
  ];

  for (const text of positiveCases) {
    assert.equal(detectCurrentLocationChatIntent(text), true, `expected true for: ${text}`);
  }

  const negativeCases = [
    // Destination-only and explicit-start queries
    '곰상까지 계단 없이',
    '정문에서 곰상까지',
    '치과대학 방면에서 곰상까지',
    // Pure obstacle reports without navigation intent
    '여기서 엘리베이터 고장났어',
    '여기에서 문이 폐쇄됐어요',
    '내 위치 앞 공사 중이에요',
    '지금 여기 침수됐어',
    '여기서 통로 막혔어',
    '현재 위치 통로 막힘',
    '현위치 통제됐어요',
    '여기서 못 지나요',
    '지금 여기 문이 안 열려요',
    '여기에서 문 잠겼어요',
    // Boundary-guard checks against unrelated Korean compounds
    '실내 위치에서 곰상까지',
    '안내위치에서 1공까지',
    '표현위치에서 도서관까지',
    // Non-string and blank inputs
    '',
    '   ',
    '\n\t ',
    null,
    undefined,
    123,
    {},
  ];

  for (const text of negativeCases) {
    assert.equal(detectCurrentLocationChatIntent(text), false, `expected false for: ${String(text)}`);
  }
});

test('formatChatLocationFailureMessage replaces manual-select prompt while preserving failure reasons', () => {
  assert.equal(
    formatChatLocationFailureMessage(''),
    '현재 위치를 확인할 수 없습니다. 출발지를 함께 입력해 주세요.',
  );
  assert.equal(
    formatChatLocationFailureMessage('   '),
    '현재 위치를 확인할 수 없습니다. 출발지를 함께 입력해 주세요.',
  );
  assert.equal(
    formatChatLocationFailureMessage(null),
    '현재 위치를 확인할 수 없습니다. 출발지를 함께 입력해 주세요.',
  );
  assert.equal(
    formatChatLocationFailureMessage(undefined),
    '현재 위치를 확인할 수 없습니다. 출발지를 함께 입력해 주세요.',
  );

  const denied = formatChatLocationFailureMessage(
    classifyGeolocationError({ code: GEOLOCATION_ERROR_CODES.PERMISSION_DENIED }).message,
  );
  assert.equal(denied, '위치 권한이 거부되었습니다. 출발지를 함께 입력해 주세요.');

  const timeout = formatChatLocationFailureMessage(
    classifyGeolocationError({ code: GEOLOCATION_ERROR_CODES.TIMEOUT }).message,
  );
  assert.equal(
    timeout,
    '위치 확인 시간이 초과되었습니다. 다시 시도하거나 출발지를 함께 입력해 주세요.',
  );

  const outOfCampus = formatChatLocationFailureMessage(
    '현재 위치가 캠퍼스 범위 밖(약 1200m)으로 확인됩니다. 출발지를 직접 선택해 주세요.',
  );
  assert.equal(
    outOfCampus,
    '현재 위치가 캠퍼스 범위 밖(약 1200m)으로 확인됩니다. 출발지를 함께 입력해 주세요.',
  );

  const lowAcc = formatChatLocationFailureMessage(
    '위치 정확도가 낮아(±180m) 출발지를 자동 설정하지 않았습니다. 출발지를 직접 선택해 주세요.',
  );
  assert.equal(
    lowAcc,
    '위치 정확도가 낮아(±180m) 출발지를 자동 설정하지 않았습니다. 출발지를 함께 입력해 주세요.',
  );

  const allBlocked = formatChatLocationFailureMessage(
    '주변 출입구와 분기점이 모두 통제 또는 제외 중입니다. 출발지를 직접 선택해 주세요.',
  );
  assert.equal(
    allBlocked,
    '주변 출입구와 분기점이 모두 통제 또는 제외 중입니다. 출발지를 함께 입력해 주세요.',
  );
});
