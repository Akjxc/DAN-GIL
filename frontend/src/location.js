import { filterActiveBlocks } from './reports.js';

export const EARTH_RADIUS_M = 6_371_000;
export const MAX_LOCATION_ACCURACY_M = 120;
export const MAX_CAMPUS_DISTANCE_M = 250;

export const GEOLOCATION_OPTIONS = Object.freeze({
  enableHighAccuracy: true,
  maximumAge: 5000,
  timeout: 10000,
});

export const GEOLOCATION_ERROR_CODES = Object.freeze({
  PERMISSION_DENIED: 1,
  POSITION_UNAVAILABLE: 2,
  TIMEOUT: 3,
});

const OBSTACLE_REPORT_TERMS_PATTERN =
  /(?:고장|폐쇄|공사|침수|막혔|막힘|통제됐|못\s*지나|안\s*열|잠겼)/;
const NAVIGATION_INTENT_TERMS_PATTERN = /(?:가|길|경로|어떻게|까지|출발|이동|안내)/;
const CURRENT_LOCATION_CHAT_PATTERN =
  /(?<![가-힣A-Za-z0-9])(?:여기서|여기에서|여기\s*출발|여기부터|현\s*위치|현재\s*위치|내\s*위치|지금\s*위치|지금\s*여기|지금\s*있는\s*곳)/;

export function detectCurrentLocationChatIntent(text) {
  if (typeof text !== 'string') return false;
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) return false;
  if (
    OBSTACLE_REPORT_TERMS_PATTERN.test(normalized) &&
    !NAVIGATION_INTENT_TERMS_PATTERN.test(normalized)
  ) {
    return false;
  }
  return CURRENT_LOCATION_CHAT_PATTERN.test(normalized);
}

export function formatChatLocationFailureMessage(message) {
  if (typeof message !== 'string' || !message.trim()) {
    return '현재 위치를 확인할 수 없습니다. 출발지를 함께 입력해 주세요.';
  }
  return message
    .trim()
    .replaceAll('출발지를 직접 선택해 주세요.', '출발지를 함께 입력해 주세요.');
}

export function isValidCoordinatePair(latitude, longitude) {
  return (
    typeof latitude === 'number' &&
    typeof longitude === 'number' &&
    Number.isFinite(latitude) &&
    Number.isFinite(longitude) &&
    latitude >= -90 &&
    latitude <= 90 &&
    longitude >= -180 &&
    longitude <= 180
  );
}

/**
 * Great-circle Haversine distance in meters between two WGS84 points.
 */
export function haversineDistanceM(lat1, lng1, lat2, lng2) {
  if (!isValidCoordinatePair(lat1, lng1) || !isValidCoordinatePair(lat2, lng2)) {
    return Number.POSITIVE_INFINITY;
  }
  const toRad = (deg) => (deg * Math.PI) / 180;
  const rLat1 = toRad(lat1);
  const rLat2 = toRad(lat2);
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rLat1) * Math.cos(rLat2) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(Math.min(1, Math.max(0, h))));
}

/**
 * Validate geolocation heading in degrees [0, 360].
 * Strictly treats 0 (due North) as valid and null/undefined/NaN/out-of-range as invalid.
 */
export function normalizeHeading(heading) {
  if (typeof heading !== 'number' || !Number.isFinite(heading)) {
    return null;
  }
  if (heading < 0 || heading > 360) {
    return null;
  }
  const normalized = ((heading % 360) + 360) % 360;
  return Object.is(normalized, -0) ? 0 : normalized;
}

/**
 * Extract a transient, normalized location object from a GeolocationPosition or plain coords object.
 * Never persists raw coordinates.
 */
export function normalizeGeolocationPosition(rawPosition) {
  const coords = rawPosition?.coords ?? rawPosition;
  if (!coords || typeof coords !== 'object') return null;

  const { latitude, longitude, accuracy, heading } = coords;
  if (!isValidCoordinatePair(latitude, longitude)) {
    return null;
  }

  const normalizedAccuracy =
    typeof accuracy === 'number' && Number.isFinite(accuracy) && accuracy >= 0
      ? accuracy
      : null;

  const timestamp =
    typeof rawPosition?.timestamp === 'number' && Number.isFinite(rawPosition.timestamp)
      ? rawPosition.timestamp
      : Date.now();

  return {
    latitude,
    longitude,
    accuracy: normalizedAccuracy,
    heading: normalizeHeading(heading),
    timestamp,
  };
}

export function classifyGeolocationError(error) {
  const code = error?.code;
  if (code === GEOLOCATION_ERROR_CODES.PERMISSION_DENIED) {
    return {
      code: 'permission_denied',
      message: '위치 권한이 거부되었습니다. 출발지를 직접 선택해 주세요.',
    };
  }
  if (code === GEOLOCATION_ERROR_CODES.TIMEOUT) {
    return {
      code: 'timeout',
      message: '위치 확인 시간이 초과되었습니다. 다시 시도하거나 출발지를 직접 선택해 주세요.',
    };
  }
  if (code === 'unsupported') {
    return {
      code: 'unsupported',
      message: '이 브라우저에서는 위치 기능을 지원하지 않습니다. 출발지를 직접 선택해 주세요.',
    };
  }
  return {
    code: 'position_unavailable',
    message: '현재 위치를 확인할 수 없습니다. 출발지를 직접 선택해 주세요.',
  };
}

/**
 * Build the full list of coordinate-bearing graph nodes eligible as route starts.
 * When serverPlaceIds (from GET /api/places) is supplied, intersects with server-accepted IDs
 * so we include outdoor junctions omitted from endpoints_only while guaranteeing API acceptance.
 */
export function buildEligibleStartNodes(allNodes = [], serverPlaceIds = null) {
  if (!Array.isArray(allNodes)) return [];
  const allowedSet =
    serverPlaceIds instanceof Set
      ? serverPlaceIds
      : Array.isArray(serverPlaceIds) && serverPlaceIds.length > 0
        ? new Set(serverPlaceIds)
        : null;

  const seen = new Set();
  const eligible = [];
  for (const node of allNodes) {
    if (!node || typeof node.id !== 'string' || !node.id || seen.has(node.id)) continue;
    if (!isValidCoordinatePair(node.latitude, node.longitude)) continue;
    if (allowedSet && allowedSet.size > 0 && !allowedSet.has(node.id)) continue;
    seen.add(node.id);
    eligible.push(node);
  }
  return eligible;
}

/**
 * Determine whether a candidate start node is currently blocked by active global reports,
 * static edge unavailability, or current-tab private edge exclusions.
 */
export function getBlockedNodeReason(
  nodeId,
  { allEdges = [], activeBlocks = [], excludedEdgeIds = [], nowMs = Date.now() } = {},
) {
  if (!nodeId || typeof nodeId !== 'string') {
    return { blocked: true, source: 'invalid', reason: '유효하지 않은 지점' };
  }

  const liveBlocks = filterActiveBlocks(activeBlocks, nowMs);
  const blockedNodeMap = new Map();
  const blockedEdgeMap = new Map();

  for (const block of liveBlocks) {
    if (block.target_type === 'node' && block.target_id) {
      if (!blockedNodeMap.has(block.target_id)) {
        blockedNodeMap.set(block.target_id, block.reason || '통제');
      }
    } else if (block.target_type === 'edge' && block.target_id) {
      if (!blockedEdgeMap.has(block.target_id)) {
        blockedEdgeMap.set(block.target_id, block.reason || '통제');
      }
    }
  }

  if (blockedNodeMap.has(nodeId)) {
    return {
      blocked: true,
      source: 'global_node',
      reason: blockedNodeMap.get(nodeId),
    };
  }

  const excludedSet = new Set(
    Array.isArray(excludedEdgeIds)
      ? excludedEdgeIds.filter((id) => typeof id === 'string' && id)
      : [],
  );

  if (Array.isArray(allEdges) && allEdges.length > 0) {
    const incident = allEdges.filter(
      (edge) => edge && (edge.from === nodeId || edge.to === nodeId),
    );
    if (incident.length > 0) {
      let hasPrivateExclusion = false;
      let globalReason = null;
      let hasStaticUnavailable = false;
      let usableCount = 0;

      for (const edge of incident) {
        const neighborId = edge.from === nodeId ? edge.to : edge.from;
        if (edge.available === false) {
          hasStaticUnavailable = true;
          continue;
        }
        if (edge.id && excludedSet.has(edge.id)) {
          hasPrivateExclusion = true;
          continue;
        }
        if (edge.id && blockedEdgeMap.has(edge.id)) {
          globalReason = globalReason || blockedEdgeMap.get(edge.id);
          continue;
        }
        if (neighborId && blockedNodeMap.has(neighborId)) {
          globalReason = globalReason || blockedNodeMap.get(neighborId);
          continue;
        }
        usableCount += 1;
      }

      if (usableCount === 0) {
        if (globalReason) {
          return { blocked: true, source: 'global_edge', reason: globalReason };
        }
        if (hasPrivateExclusion) {
          return { blocked: true, source: 'private_exclusion', reason: '개인 제외' };
        }
        if (hasStaticUnavailable) {
          return { blocked: true, source: 'unavailable', reason: '통행 불가' };
        }
      }
    }
  }

  return { blocked: false, source: null, reason: null };
}

/**
 * Map a transient geolocation fix to the nearest available campus graph node.
 * Falls back to manual selection when accuracy is too low, location is outside campus,
 * or all nearby nodes are blocked/excluded.
 */
export function mapLocationToStartNode(
  rawPosition,
  {
    nodes = [],
    edges = [],
    serverPlaceIds = null,
    activeBlocks = [],
    excludedEdgeIds = [],
    nowMs = Date.now(),
    maxAccuracyM = MAX_LOCATION_ACCURACY_M,
    maxCampusDistanceM = MAX_CAMPUS_DISTANCE_M,
  } = {},
) {
  const pos = normalizeGeolocationPosition(rawPosition);
  if (!pos) {
    return {
      status: 'invalid_position',
      node: null,
      distanceM: null,
      accuracyM: null,
      skippedBlockedNodes: [],
      requiresManualSelection: true,
      message: '위치 좌표가 올바르지 않습니다. 출발지를 직접 선택해 주세요.',
    };
  }

  if (pos.accuracy == null || pos.accuracy > maxAccuracyM) {
    const accLabel = pos.accuracy == null ? '정확도 미확인' : `±${Math.round(pos.accuracy)}m`;
    return {
      status: 'low_accuracy',
      node: null,
      distanceM: null,
      accuracyM: pos.accuracy,
      skippedBlockedNodes: [],
      requiresManualSelection: true,
      message: `위치 정확도가 낮아(${accLabel}) 출발지를 자동 설정하지 않았습니다. 출발지를 직접 선택해 주세요.`,
    };
  }

  const eligible = buildEligibleStartNodes(nodes, serverPlaceIds);
  if (eligible.length === 0) {
    return {
      status: 'no_available_node',
      node: null,
      distanceM: null,
      accuracyM: pos.accuracy,
      skippedBlockedNodes: [],
      requiresManualSelection: true,
      message: '매핑 가능한 캠퍼스 지점 목록을 불러오지 못했습니다. 출발지를 직접 선택해 주세요.',
    };
  }

  const ranked = eligible
    .map((node) => ({
      node,
      distanceM: haversineDistanceM(pos.latitude, pos.longitude, node.latitude, node.longitude),
    }))
    .sort((a, b) => {
      if (Math.abs(a.distanceM - b.distanceM) > 1e-6) {
        return a.distanceM - b.distanceM;
      }
      const aEnt = a.node.kind === 'entrance' ? 0 : 1;
      const bEnt = b.node.kind === 'entrance' ? 0 : 1;
      if (aEnt !== bEnt) return aEnt - bEnt;
      return a.node.id.localeCompare(b.node.id);
    });

  if (ranked[0].distanceM > maxCampusDistanceM) {
    return {
      status: 'out_of_campus',
      node: null,
      distanceM: Math.round(ranked[0].distanceM),
      accuracyM: pos.accuracy,
      skippedBlockedNodes: [],
      requiresManualSelection: true,
      message: `현재 위치가 캠퍼스 범위 밖(약 ${Math.round(ranked[0].distanceM)}m)으로 확인됩니다. 출발지를 직접 선택해 주세요.`,
    };
  }

  const skippedBlockedNodes = [];
  for (const candidate of ranked) {
    if (candidate.distanceM > maxCampusDistanceM) break;
    const blockStatus = getBlockedNodeReason(candidate.node.id, {
      allEdges: edges,
      activeBlocks,
      excludedEdgeIds,
      nowMs,
    });
    if (blockStatus.blocked) {
      skippedBlockedNodes.push({
        node: candidate.node,
        distanceM: Math.round(candidate.distanceM),
        source: blockStatus.source,
        reason: blockStatus.reason,
      });
      continue;
    }

    const roundedDist = Math.round(candidate.distanceM);
    const nodeName = candidate.node.name || candidate.node.id;
    let message = `내 위치 기준 출발지: ${nodeName} (약 ${roundedDist}m)`;
    if (skippedBlockedNodes.length > 0) {
      const firstSkipped = skippedBlockedNodes[0];
      const skippedName = firstSkipped.node.name || firstSkipped.node.id;
      const skippedReason = firstSkipped.reason || '통제';
      message = `가장 가까운 ${skippedName}(${skippedReason})을 건너뛰고 ${nodeName}(약 ${roundedDist}m)으로 출발지를 설정했습니다.`;
    }

    return {
      status: 'ok',
      node: candidate.node,
      distanceM: roundedDist,
      accuracyM: pos.accuracy,
      skippedBlockedNodes,
      requiresManualSelection: false,
      message,
    };
  }

  return {
    status: 'no_available_node',
    node: null,
    distanceM: null,
    accuracyM: pos.accuracy,
    skippedBlockedNodes,
    requiresManualSelection: true,
    message: '주변 출입구와 분기점이 모두 통제 또는 제외 중입니다. 출발지를 직접 선택해 주세요.',
  };
}

/**
 * Pure controller pairing watchPosition and clearWatch with stale-callback guards.
 * Never starts geolocation automatically; callers must explicitly invoke startTracking()
 * or requestSingleFix().
 */
export function createLocationController({
  geolocation = typeof navigator !== 'undefined' ? navigator.geolocation : null,
  onUpdate,
  onError,
  options = GEOLOCATION_OPTIONS,
} = {}) {
  let trackingWatchId = null;
  let trackingSession = 0;
  let tracking = false;
  let disposed = false;

  let singleFixWatchId = null;
  let singleFixTimer = null;
  let singleFixSession = 0;
  let singleFixResolve = null;

  function hasGeolocationApi() {
    return Boolean(
      geolocation &&
        typeof geolocation.watchPosition === 'function' &&
        typeof geolocation.clearWatch === 'function',
    );
  }

  function clearWatchSafe(id) {
    if (id !== null && id !== undefined && hasGeolocationApi()) {
      geolocation.clearWatch(id);
    }
  }

  function cancelSingleFix(reason = 'cancelled') {
    singleFixSession += 1;
    if (singleFixTimer !== null) {
      clearTimeout(singleFixTimer);
      singleFixTimer = null;
    }
    const id = singleFixWatchId;
    singleFixWatchId = null;
    clearWatchSafe(id);
    if (singleFixResolve) {
      const resolve = singleFixResolve;
      singleFixResolve = null;
      resolve({ ok: false, cancelled: true, error: { code: reason, message: '' } });
    }
  }

  function stopTracking() {
    trackingSession += 1;
    tracking = false;
    const id = trackingWatchId;
    trackingWatchId = null;
    clearWatchSafe(id);
  }

  function startTracking() {
    if (disposed) return false;
    if (!hasGeolocationApi()) {
      const err = classifyGeolocationError({ code: 'unsupported' });
      onError?.(err);
      return false;
    }
    stopTracking();
    const session = trackingSession;
    tracking = true;

    let watchId = null;
    let settledSynchronously = false;

    const handleSuccess = (rawPosition) => {
      if (disposed || !tracking || session !== trackingSession) return;
      const normalized = normalizeGeolocationPosition(rawPosition);
      if (!normalized) return;
      onUpdate?.(normalized);
    };

    const handleError = (rawError) => {
      if (disposed || !tracking || session !== trackingSession) return;
      const classified = classifyGeolocationError(rawError);
      if (classified.code === 'permission_denied') {
        settledSynchronously = true;
        stopTracking();
      }
      onError?.(classified);
    };

    watchId = geolocation.watchPosition(handleSuccess, handleError, options);
    if (settledSynchronously || disposed || !tracking || session !== trackingSession) {
      clearWatchSafe(watchId);
      return false;
    }
    trackingWatchId = watchId;
    return true;
  }

  function requestSingleFix({ timeoutMs = options?.timeout ?? GEOLOCATION_OPTIONS.timeout } = {}) {
    if (disposed) {
      return Promise.resolve({ ok: false, cancelled: true, error: { code: 'disposed', message: '' } });
    }
    if (!hasGeolocationApi()) {
      return Promise.resolve({
        ok: false,
        cancelled: false,
        error: classifyGeolocationError({ code: 'unsupported' }),
      });
    }

    cancelSingleFix('superseded');
    const session = singleFixSession;

    return new Promise((resolve) => {
      singleFixResolve = resolve;
      let settled = false;
      let watchId = null;

      const finish = (result) => {
        if (settled || session !== singleFixSession) return;
        settled = true;
        if (singleFixTimer !== null) {
          clearTimeout(singleFixTimer);
          singleFixTimer = null;
        }
        const idToClear = watchId !== null ? watchId : singleFixWatchId;
        singleFixWatchId = null;
        watchId = null;
        clearWatchSafe(idToClear);
        if (singleFixResolve === resolve) {
          singleFixResolve = null;
        }
        resolve(result);
      };

      if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
        singleFixTimer = setTimeout(() => {
          finish({
            ok: false,
            cancelled: false,
            error: classifyGeolocationError({ code: GEOLOCATION_ERROR_CODES.TIMEOUT }),
          });
        }, timeoutMs);
      }

      watchId = geolocation.watchPosition(
        (rawPosition) => {
          const normalized = normalizeGeolocationPosition(rawPosition);
          if (!normalized) return;
          finish({ ok: true, cancelled: false, position: normalized });
        },
        (rawError) => {
          finish({
            ok: false,
            cancelled: false,
            error: classifyGeolocationError(rawError),
          });
        },
        options,
      );

      if (settled || disposed || session !== singleFixSession) {
        clearWatchSafe(watchId);
        watchId = null;
        singleFixWatchId = null;
      } else {
        singleFixWatchId = watchId;
      }
    });
  }

  function dispose() {
    disposed = true;
    stopTracking();
    cancelSingleFix('disposed');
  }

  return {
    startTracking,
    stopTracking,
    requestSingleFix,
    cancelSingleFix,
    dispose,
    isTracking: () => tracking,
    getActiveWatchId: () => trackingWatchId,
  };
}
