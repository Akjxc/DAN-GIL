import { normalizeEdgeIds } from './segmentSelection.js';

export const ALLOWED_ALTERNATIVE_KINDS = new Set(['min_stairs', 'outdoor_gentle']);

/**
 * Determine whether a no_route response authorizes an explicit exception-route comparison prompt.
 * Absent or null alternative_request means no prompt may be shown.
 */
export function hasAlternativeRequest(noRouteInfo) {
  if (!noRouteInfo || noRouteInfo.status !== 'no_route') return false;
  const req = noRouteInfo.alternative_request;
  if (!req || typeof req !== 'object') return false;
  if (typeof req.start_node_id !== 'string' || !req.start_node_id) return false;
  if (typeof req.end_node_id !== 'string' || !req.end_node_id) return false;
  if (!Array.isArray(req.exclude_conditions) || !req.exclude_conditions.includes('stair')) {
    return false;
  }
  if (req.allow_exceptions !== false) return false;
  if (req.metric === 'distance') return false;
  return true;
}

/**
 * Build the POST /api/routes payload for explicit comparison.
 * Preserves the entire alternative_request verbatim, merges any extra current-tab personal
 * exclusions, retains allow_exceptions: false, and sets compare_alternatives: true.
 */
export function buildAlternativeComparePayload(
  alternativeRequest,
  { extraExcludedEdgeIds = [] } = {},
) {
  if (!alternativeRequest || typeof alternativeRequest !== 'object') {
    throw new Error('예외 경로 비교 요청 정보가 없습니다.');
  }
  const mergedExcluded = normalizeEdgeIds([
    ...(Array.isArray(alternativeRequest.excluded_edge_ids)
      ? alternativeRequest.excluded_edge_ids
      : []),
    ...(Array.isArray(extraExcludedEdgeIds) ? extraExcludedEdgeIds : []),
  ]);

  return {
    ...alternativeRequest,
    excluded_edge_ids: mergedExcluded,
    allow_exceptions: false,
    compare_alternatives: true,
  };
}

/**
 * Normalize the response from POST /api/routes with compare_alternatives: true.
 * - If a strict stair-free path became newly available (status === 'ok'), returns strict_available.
 * - Otherwise returns 0..2 validated alternative candidates without auto-selecting any candidate.
 */
export function normalizeAlternativesResponse(result) {
  if (!result || typeof result !== 'object') {
    throw new Error('예외 경로 비교 응답을 해석하지 못했습니다.');
  }
  if (result.status === 'ok' && Array.isArray(result.nodes) && result.nodes.length > 0) {
    return {
      kind: 'strict_available',
      route: result,
      alternatives: [],
      noRouteInfo: null,
    };
  }
  if (result.status !== 'no_route') {
    throw new Error('올바른 예외 경로 비교 결과를 받지 못했습니다.');
  }

  const rawList = Array.isArray(result.alternatives) ? result.alternatives : [];
  const seenKinds = new Set();
  const alternatives = [];

  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    if (!ALLOWED_ALTERNATIVE_KINDS.has(item.kind) || seenKinds.has(item.kind)) continue;
    if (typeof item.label !== 'string' || !item.label.trim()) continue;
    if (typeof item.includes_stairs !== 'boolean') continue;
    if (
      !item.route ||
      item.route.status !== 'ok' ||
      !Array.isArray(item.route.nodes) ||
      item.route.nodes.length === 0
    ) {
      continue;
    }
    seenKinds.add(item.kind);
    alternatives.push({
      kind: item.kind,
      label: item.label.trim(),
      includes_stairs: item.includes_stairs,
      route: item.route,
    });
    if (alternatives.length >= 2) break;
  }

  return {
    kind: 'alternatives',
    route: null,
    alternatives,
    noRouteInfo: result,
  };
}

/**
 * Derive strict routing conditions from an alternative_request so subsequent report refreshes
 * or personal exclusions preserve metric, departure_at, and strict stair exclusion.
 */
export function buildStrictConditionsFromAlternativeRequest(
  alternativeRequest,
  fallback = {},
) {
  if (!alternativeRequest || typeof alternativeRequest !== 'object') {
    return fallback;
  }
  const isIndoor = alternativeRequest.metric === 'indoor_priority';
  return {
    start: alternativeRequest.start_node_id || fallback.start,
    end: alternativeRequest.end_node_id || fallback.end,
    mode: isIndoor ? 'indoor' : 'accessible',
    indoorAvoidStairs: isIndoor,
    avoid: true,
    departure: fallback.departure ?? '',
    departureAt:
      alternativeRequest.departure_at !== undefined
        ? alternativeRequest.departure_at || undefined
        : fallback.departureAt,
    excludedEdgeIds: normalizeEdgeIds(alternativeRequest.excluded_edge_ids || []),
  };
}

export function measuredStairCount(metrics) {
  const count = metrics?.stairs_count;
  return Number.isInteger(count) && count > 0 ? count : null;
}

/**
 * Format stair inclusion label for an alternative candidate without inventing missing counts.
 */
export function formatAlternativeStairBadge(candidate) {
  if (!candidate) return '';
  if (!candidate.includes_stairs) return '계단 없음';
  const metrics = candidate.route?.metrics;
  const steps = measuredStairCount(metrics);
  if (steps != null) {
    return `계단 포함 · ${steps}단`;
  }
  if (Number.isFinite(metrics?.stair_sections) && metrics.stair_sections > 0) {
    return `계단 포함 · ${metrics.stair_sections}개 구간`;
  }
  return '계단 포함';
}

/**
 * Format actual stair status for an active displayed route (especially after selecting an
 * exception alternative) without inventing unknown step counts or claiming stair-free.
 */
export function formatActiveRouteStairSummary(route, activeAlternativeMeta = null) {
  if (!route) return null;
  // Outdoor sections are expected in indoor-priority routes, even on stairs.
  if (route.metric === 'indoor_priority' && !activeAlternativeMeta && !route.exclude_conditions?.includes('stair')) {
    return null;
  }
  const edgeStairCount = Array.isArray(route.edges)
    ? route.edges.filter((edge) => edge?.condition === 'stair').length
    : 0;
  const stairSections = Number.isFinite(route?.metrics?.stair_sections)
    ? route.metrics.stair_sections
    : edgeStairCount;
  const stairsCount = measuredStairCount(route.metrics);

  if (stairSections > 0) {
    const stepText = stairsCount != null ? `${stairsCount}단` : '단수 미확인';
    return `계단 ${stairSections}구간 포함 (${stepText})`;
  }
  if (activeAlternativeMeta?.includes_stairs) {
    return '계단 포함 (단수 미확인)';
  }
  if (activeAlternativeMeta?.label) {
    return `${activeAlternativeMeta.label} (계단 없음)`;
  }
  return null;
}

export function getRouteSignature(route) {
  if (!route || typeof route !== 'object') return '';
  const edgeIds = Array.isArray(route.edges)
    ? route.edges.map((edge) => edge?.id).filter(Boolean)
    : [];
  if (edgeIds.length > 0) return `edges:${edgeIds.join('|')}`;
  const nodeIds = Array.isArray(route.nodes)
    ? route.nodes.map((node) => node?.id).filter(Boolean)
    : [];
  return `nodes:${nodeIds.join('|')}`;
}

export function routeConflictsWithBlocksOrExclusions(
  route,
  { activeBlocks = [], excludedEdgeIds = [] } = {},
) {
  if (!route) return false;
  const excludedSet = new Set(normalizeEdgeIds(excludedEdgeIds));
  const routeEdges = Array.isArray(route.edges) ? route.edges : [];
  const routeNodes = Array.isArray(route.nodes) ? route.nodes : [];

  if (excludedSet.size > 0 && routeEdges.some((edge) => excludedSet.has(edge?.id))) {
    return true;
  }
  for (const block of activeBlocks) {
    if (!block) continue;
    if (block.target_type === 'node' && routeNodes.some((n) => n?.id === block.target_id)) {
      return true;
    }
    if (block.target_type === 'edge' && routeEdges.some((e) => e?.id === block.target_id)) {
      return true;
    }
  }
  return false;
}

/**
 * Revalidate a user-selected exception candidate against a freshly fetched comparison response
 * and active blocks/exclusions. Never silently swaps to another route or strict route.
 */
export function revalidateSelectedCandidate(
  candidate,
  normalizedCompare,
  { activeBlocks = [], excludedEdgeIds = [] } = {},
) {
  if (!candidate?.route || !normalizedCompare) {
    return {
      ok: false,
      reason: 'invalid',
      message: '선택한 예외 경로 후보를 확인할 수 없습니다. 다시 비교해 주세요.',
      refreshedAlternatives: [],
    };
  }
  if (normalizedCompare.kind === 'strict_available') {
    return {
      ok: false,
      reason: 'strict_available',
      message:
        '계단 없는 경로를 다시 이용할 수 있습니다. 기존 예외 후보를 자동으로 바꾸지 않았으니 경로 찾기를 다시 눌러 확인해 주세요.',
      refreshedAlternatives: [],
    };
  }
  const desiredSig = getRouteSignature(candidate.route);
  const matched = (normalizedCompare.alternatives || []).find(
    (item) =>
      item.kind === candidate.kind &&
      getRouteSignature(item.route) === desiredSig &&
      !routeConflictsWithBlocksOrExclusions(item.route, { activeBlocks, excludedEdgeIds }),
  );
  if (!matched) {
    return {
      ok: false,
      reason: 'changed',
      message:
        '통제 또는 제외 조건이 변경되어 선택한 후보를 그대로 적용할 수 없습니다. 갱신된 후보를 확인한 뒤 다시 선택해 주세요.',
      refreshedAlternatives: normalizedCompare.alternatives || [],
    };
  }
  return {
    ok: true,
    candidate: matched,
    refreshedAlternatives: normalizedCompare.alternatives || [],
  };
}
