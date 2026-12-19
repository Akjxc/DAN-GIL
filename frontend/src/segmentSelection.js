import { BUILDING_NAMES, formatFloor } from './portals.js';

export const CONDITION_LABELS = {
  flat: '평지',
  slope: '경사',
  stair: '계단',
  elevator: '엘리베이터',
};

export function normalizeEdgeIds(edgeIds) {
  if (!Array.isArray(edgeIds)) return [];
  const seen = new Set();
  const result = [];
  for (const raw of edgeIds) {
    if (typeof raw !== 'string') continue;
    const id = raw.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
  }
  return result;
}

export function toggleEdgeId(edgeIds = [], edgeId) {
  const normalized = normalizeEdgeIds(edgeIds);
  if (typeof edgeId !== 'string' || !edgeId.trim()) return normalized;
  const target = edgeId.trim();
  if (normalized.includes(target)) {
    return normalized.filter((id) => id !== target);
  }
  return [...normalized, target];
}

export function mergeExcludedEdgeIds(appliedIds = [], pendingIds = []) {
  return normalizeEdgeIds([...(Array.isArray(appliedIds) ? appliedIds : []), ...(Array.isArray(pendingIds) ? pendingIds : [])]);
}

export function countSegmentSelectedEdges(segment, pendingIds = []) {
  const edgeIds = Array.isArray(segment?.edgeIds) ? segment.edgeIds : [];
  if (edgeIds.length === 0 || !Array.isArray(pendingIds) || pendingIds.length === 0) {
    return 0;
  }
  const pendingSet = new Set(pendingIds);
  let count = 0;
  for (const id of edgeIds) {
    if (pendingSet.has(id)) count += 1;
  }
  return count;
}

export function isSegmentSelected(segment, pendingIds = []) {
  return countSegmentSelectedEdges(segment, pendingIds) > 0;
}

export function shouldShowExclusionBar(pendingIds = [], appliedIds = []) {
  return normalizeEdgeIds(pendingIds).length > 0 || normalizeEdgeIds(appliedIds).length > 0;
}

function buildRouteNodeLookup(route, routeNames = {}) {
  const lookup = { ...routeNames };
  for (const node of route?.nodes || []) {
    if (node?.id) {
      lookup[node.id] = { ...lookup[node.id], ...node };
    }
  }
  return lookup;
}

function resolveNodeLabel(nodeId, nodeLookup) {
  if (!nodeId) return '';
  return nodeLookup[nodeId]?.name || nodeId;
}

export function resolveEdgeDisplayName(edge, { edgeNames = {}, routeNames = {}, route = null } = {}) {
  if (!edge) return '';
  if (edge.id && edgeNames && Object.hasOwn(edgeNames, edge.id) && edgeNames[edge.id]) {
    return edgeNames[edge.id];
  }
  if (typeof edge.name === 'string' && edge.name.trim()) {
    return edge.name.trim();
  }
  const nodeLookup = buildRouteNodeLookup(route, routeNames);
  const fromName = resolveNodeLabel(edge.from, nodeLookup);
  const toName = resolveNodeLabel(edge.to, nodeLookup);
  if (fromName && toName) {
    return `${fromName} → ${toName}`;
  }
  return edge.id || '';
}

/**
 * Resolve every actual route edge belonging to a rendered map segment (including
 * multi-edge indoor schematic spans and merged outdoor polylines).
 */
export function getSegmentEdgeOptions(segment, route, edgeNames = {}, routeNames = {}) {
  const segmentEdgeIds = normalizeEdgeIds(segment?.edgeIds);
  if (segmentEdgeIds.length === 0) return [];

  const routeEdges = Array.isArray(route?.edges) ? route.edges : [];
  const edgeById = new Map();
  for (const edge of routeEdges) {
    if (edge?.id && !edgeById.has(edge.id)) {
      edgeById.set(edge.id, edge);
    }
  }

  const nodeLookup = buildRouteNodeLookup(route, routeNames);

  return segmentEdgeIds.map((id) => {
    const edge = edgeById.get(id) || { id };
    const fromName = resolveNodeLabel(edge.from, nodeLookup);
    const toName = resolveNodeLabel(edge.to, nodeLookup);
    const kind = edge.kind || (segment?.kind === 'indoor' ? 'indoorPath' : 'outdoorPath');
    const condition = edge.condition || null;
    return {
      id,
      name: resolveEdgeDisplayName(edge, { edgeNames, routeNames, route }),
      fromId: edge.from || null,
      toId: edge.to || null,
      fromName,
      toName,
      kind,
      kindLabel: kind === 'indoorPath' ? '실내' : '실외',
      condition,
      conditionLabel: condition ? CONDITION_LABELS[condition] || condition : '',
    };
  });
}

export function describeSegmentLabel(segment, route, edgeNames = {}, routeNames = {}) {
  const options = getSegmentEdgeOptions(segment, route, edgeNames, routeNames);
  if (options.length === 1) {
    return options[0].name;
  }

  const nodeLookup = buildRouteNodeLookup(route, routeNames);
  const firstNode = segment?.nodes?.[0];
  const lastNode = segment?.nodes?.at(-1);
  const firstName = firstNode ? resolveNodeLabel(firstNode.id, nodeLookup) || firstNode.name : '';
  const lastName = lastNode ? resolveNodeLabel(lastNode.id, nodeLookup) || lastNode.name : '';

  if (segment?.kind === 'indoor') {
    const buildingName =
      (segment.buildingId && BUILDING_NAMES[segment.buildingId]) ||
      firstName.split(/\s+(?:지하\s*\d+층|\d+층|출입구)/)[0] ||
      '실내';
    const entryFloor = formatFloor(segment.entryFloor);
    const exitFloor = formatFloor(segment.exitFloor);
    const span =
      entryFloor && exitFloor
        ? entryFloor === exitFloor
          ? entryFloor
          : `${entryFloor}→${exitFloor}`
        : entryFloor || exitFloor;
    const base = span ? `${buildingName} ${span} 실내 개략 구간` : `${buildingName} 실내 개략 구간`;
    return options.length > 1 ? `${base} (${options.length}개 세부 구간)` : base;
  }

  const base = firstName && lastName ? `${firstName} → ${lastName}` : '실외 이동 구간';
  return options.length > 1 ? `${base} (${options.length}개 세부 구간)` : base;
}

export function buildRouteConditionsSnapshot({
  start,
  end,
  mode = 'shortest',
  indoorAvoidStairs = false,
  avoid = false,
  departure = '',
  departureAt = undefined,
} = {}) {
  const resolvedMode = ['accessible', 'indoor', 'shortest'].includes(mode) ? mode : 'shortest';
  const resolvedIndoorAvoid = resolvedMode === 'indoor' ? Boolean(indoorAvoidStairs) : false;
  const resolvedAvoid =
    resolvedMode === 'accessible' ? true : resolvedMode === 'indoor' ? resolvedIndoorAvoid : false;
  return {
    start,
    end,
    mode: resolvedMode,
    indoorAvoidStairs: resolvedIndoorAvoid,
    avoid: resolvedAvoid || Boolean(avoid && resolvedMode !== 'shortest'),
    departure: typeof departure === 'string' ? departure : '',
    departureAt,
  };
}

export function resolveChatRouteConditions(routeResult, fallback = {}) {
  const start = routeResult?.nodes?.[0]?.id || fallback.start;
  const end = routeResult?.nodes?.at(-1)?.id || fallback.end;
  const metric = routeResult?.metric;
  const hasStair = Array.isArray(routeResult?.edges)
    ? routeResult.edges.some((edge) => edge?.condition === 'stair')
    : false;
  const explicitExcludeConditions = Array.isArray(routeResult?.exclude_conditions)
    ? routeResult.exclude_conditions
    : null;
  const explicitAvoidStairs =
    explicitExcludeConditions !== null
      ? explicitExcludeConditions.includes('stair')
      : null;

  let mode = fallback.mode || 'accessible';
  let indoorAvoidStairs = Boolean(fallback.indoorAvoidStairs);
  let avoid = Boolean(fallback.avoid);

  if (metric === 'distance') {
    mode = 'shortest';
    indoorAvoidStairs = false;
    avoid = false;
  } else if (metric === 'indoor_priority') {
    mode = 'indoor';
    if (explicitAvoidStairs !== null) {
      indoorAvoidStairs = explicitAvoidStairs;
    } else {
      indoorAvoidStairs = hasStair ? false : Boolean(fallback.indoorAvoidStairs);
    }
    avoid = indoorAvoidStairs;
  } else if (metric === 'cost') {
    if (explicitAvoidStairs !== null) {
      mode = explicitAvoidStairs ? 'accessible' : 'shortest';
      indoorAvoidStairs = false;
      avoid = explicitAvoidStairs;
    } else if (
      hasStair ||
      routeResult?.allow_exceptions === true ||
      Boolean(routeResult?.exception_notice)
    ) {
      // Do not assume every cost route is stair-free; preserve explicit strict retry
      // only when caller was already using strict stair exclusion.
      if (fallback.mode === 'accessible' || fallback.avoid === true) {
        mode = fallback.mode === 'indoor' ? 'indoor' : 'accessible';
        indoorAvoidStairs = mode === 'indoor' ? Boolean(fallback.indoorAvoidStairs) : false;
        avoid = true;
      } else {
        mode = 'shortest';
        indoorAvoidStairs = false;
        avoid = false;
      }
    } else {
      mode = 'accessible';
      indoorAvoidStairs = false;
      avoid = true;
    }
  }

  const snapshot = buildRouteConditionsSnapshot({
    start,
    end,
    mode,
    indoorAvoidStairs,
    avoid,
    departure: fallback.departure ?? '',
    departureAt: fallback.departureAt,
  });
  // The manual form has no unrestricted cost option. Keep the chat metric for reroutes.
  if (metric === 'cost' && mode === 'shortest') snapshot.retryMode = 'cost';
  return snapshot;
}

export function isStaleRevision(capturedRevision, currentRevision) {
  return capturedRevision !== currentRevision;
}
