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

/**
 * Format stair inclusion label for an alternative candidate without inventing missing counts.
 */
export function formatAlternativeStairBadge(candidate) {
  if (!candidate) return '';
  if (!candidate.includes_stairs) return '계단 없음';
  const metrics = candidate.route?.metrics;
  if (Number.isFinite(metrics?.stairs_count) && metrics.stairs_count > 0) {
    return `계단 포함 · ${metrics.stairs_count}단`;
  }
  if (Number.isFinite(metrics?.stair_sections) && metrics.stair_sections > 0) {
    return `계단 포함 · ${metrics.stair_sections}개 구간`;
  }
  return '계단 포함';
}
