import { BUILDING_NAMES, formatFloor, getNodeBuildingId, hasCoordinates } from './portals.js';

export const REPORT_REASONS = ['폐쇄', '고장', '공사', '침수'];
export const REPORT_TARGET_TYPES = ['node', 'edge'];
export const BLOCKS_POLL_INTERVAL_MS = 20_000;
export const REPORT_TTL_HOURS = 2;

export function parseIsoMs(isoString) {
  if (typeof isoString !== 'string' || !isoString.trim()) return Number.NaN;
  return Date.parse(isoString);
}

export function isValidReportPayload(payload) {
  if (!payload || typeof payload !== 'object') return false;
  if (!REPORT_TARGET_TYPES.includes(payload.target_type)) return false;
  if (typeof payload.target_id !== 'string' || !payload.target_id.trim()) return false;
  if (!REPORT_REASONS.includes(payload.reason)) return false;
  return true;
}

export function blockKey(block) {
  if (!block) return '';
  return `${block.target_type || ''}:${block.target_id || ''}:${block.reason || ''}`;
}

export function isBlockActive(block, nowMs = Date.now()) {
  if (!block || typeof block !== 'object') return false;
  if (!isValidReportPayload(block)) return false;
  const expiresMs = parseIsoMs(block.expires_at);
  return Number.isFinite(expiresMs) && expiresMs > nowMs;
}

export function filterActiveBlocks(blocks, nowMs = Date.now()) {
  if (!Array.isArray(blocks) || blocks.length === 0) return [];
  const seen = new Set();
  const active = [];
  for (const block of blocks) {
    if (!isBlockActive(block, nowMs)) continue;
    const dedupeKey = block.id || blockKey(block);
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    active.push(block);
  }
  return active;
}

export function mergeReportIntoBlocks(blocks, report, nowMs = Date.now()) {
  const current = filterActiveBlocks(blocks, nowMs);
  if (!isBlockActive(report, nowMs)) return current;
  const incomingKey = blockKey(report);
  const filtered = current.filter(
    (item) => item.id !== report.id && blockKey(item) !== incomingKey,
  );
  return [...filtered, report];
}

export function hasDuplicateActiveReport(blocks, candidate, nowMs = Date.now()) {
  if (!isValidReportPayload(candidate)) return null;
  const candidateKey = blockKey({
    target_type: candidate.target_type,
    target_id: candidate.target_id.trim(),
    reason: candidate.reason,
  });
  return (
    filterActiveBlocks(blocks, nowMs).find((item) => blockKey(item) === candidateKey) || null
  );
}

export function getNextExpiryDelayMs(blocks, nowMs = Date.now()) {
  const active = filterActiveBlocks(blocks, nowMs);
  if (active.length === 0) return null;
  let soonest = Infinity;
  for (const block of active) {
    const expiresMs = parseIsoMs(block.expires_at);
    if (expiresMs < soonest) soonest = expiresMs;
  }
  if (!Number.isFinite(soonest)) return null;
  return Math.max(50, soonest - nowMs + 50);
}

export function blockAffectsRoute(block, route) {
  if (!block || !route) return false;
  if (block.target_type === 'node') {
    return Array.isArray(route.nodes) && route.nodes.some((n) => n?.id === block.target_id);
  }
  if (block.target_type === 'edge') {
    return Array.isArray(route.edges) && route.edges.some((e) => e?.id === block.target_id);
  }
  return false;
}

export function getBlockTrackingId(block) {
  return block?.id || blockKey(block);
}

/**
 * Return unexpired blocks that intersect `route` and have not already triggered a
 * successful reroute (tracked in `handledIds`). Uses `getBlockTrackingId(block)` (the
 * report ID when present, falling back to `blockKey(block)` only if ID is absent) so a
 * brand-new report ID for the same target/reason is still detected.
 */
export function findRelevantNewBlocks(blocks, route, handledIds = new Set(), nowMs = Date.now()) {
  if (!route) return [];
  const active = filterActiveBlocks(blocks, nowMs);
  return active.filter((block) => {
    const trackingId = getBlockTrackingId(block);
    if (handledIds.has(trackingId)) return false;
    return blockAffectsRoute(block, route);
  });
}

export function buildBuildingAnchors(nodes = []) {
  const buckets = new Map();
  for (const node of nodes) {
    if (!hasCoordinates(node)) continue;
    const buildingId = getNodeBuildingId(node);
    if (!buildingId) continue;
    if (!buckets.has(buildingId)) buckets.set(buildingId, []);
    buckets.get(buildingId).push(node);
  }

  const anchors = {};
  for (const [buildingId, list] of buckets.entries()) {
    const lat = list.reduce((sum, n) => sum + n.latitude, 0) / list.length;
    const lng = list.reduce((sum, n) => sum + n.longitude, 0) / list.length;
    const buildingName =
      (Object.hasOwn(BUILDING_NAMES, buildingId) && BUILDING_NAMES[buildingId]) ||
      list[0]?.name?.split(/\s+(?:지하\s*\d+층|\d+층|출입구)/)[0] ||
      buildingId;
    anchors[buildingId] = {
      buildingId,
      buildingName,
      latitude: lat,
      longitude: lng,
    };
  }
  return anchors;
}

export function resolveBlockTargetName(block, { nodesById = {}, edgesById = {} } = {}) {
  if (!block?.target_id) return '';
  if (block.target_type === 'node') {
    const node = nodesById[block.target_id];
    if (node?.name) return node.name;
    return block.target_id;
  }
  const edge = edgesById[block.target_id];
  if (edge?.name) return edge.name;
  if (edge?.from && edge?.to) {
    const fromName = nodesById[edge.from]?.name || edge.from;
    const toName = nodesById[edge.to]?.name || edge.to;
    return `${fromName} → ${toName}`;
  }
  return block.target_id;
}

export function resolveBlockMarker(
  block,
  { nodesById = {}, edgesById = {}, buildingAnchors = {} } = {},
) {
  const targetName = resolveBlockTargetName(block, { nodesById, edgesById });
  let latitude = null;
  let longitude = null;
  let isBuildingLevel = false;
  let buildingId = null;

  if (block.target_type === 'node') {
    const node = nodesById[block.target_id];
    buildingId = getNodeBuildingId(node);
    if (hasCoordinates(node)) {
      latitude = node.latitude;
      longitude = node.longitude;
    } else if (buildingId && buildingAnchors[buildingId]) {
      latitude = buildingAnchors[buildingId].latitude;
      longitude = buildingAnchors[buildingId].longitude;
      isBuildingLevel = true;
    }
  } else if (block.target_type === 'edge') {
    const edge = edgesById[block.target_id];
    const fromNode = edge?.from ? nodesById[edge.from] : null;
    const toNode = edge?.to ? nodesById[edge.to] : null;
    buildingId = getNodeBuildingId(fromNode) || getNodeBuildingId(toNode);
    if (hasCoordinates(fromNode) && hasCoordinates(toNode)) {
      latitude = (fromNode.latitude + toNode.latitude) / 2;
      longitude = (fromNode.longitude + toNode.longitude) / 2;
    } else if (hasCoordinates(fromNode)) {
      latitude = fromNode.latitude;
      longitude = fromNode.longitude;
    } else if (hasCoordinates(toNode)) {
      latitude = toNode.latitude;
      longitude = toNode.longitude;
    } else if (buildingId && buildingAnchors[buildingId]) {
      latitude = buildingAnchors[buildingId].latitude;
      longitude = buildingAnchors[buildingId].longitude;
      isBuildingLevel = true;
    }
  }

  const buildingName =
    (buildingId && buildingAnchors[buildingId]?.buildingName) ||
    (buildingId && Object.hasOwn(BUILDING_NAMES, buildingId) ? BUILDING_NAMES[buildingId] : null);

  const hasAnchor = Number.isFinite(latitude) && Number.isFinite(longitude);

  return {
    ...block,
    targetName,
    buildingId,
    buildingName,
    latitude,
    longitude,
    hasAnchor,
    isBuildingLevel,
  };
}

export function groupBlockMarkers(blocks, lookup = {}, nowMs = Date.now()) {
  const active = filterActiveBlocks(blocks, nowMs);
  const groups = new Map();
  const unplaced = [];

  for (const block of active) {
    const resolved = resolveBlockMarker(block, lookup);
    if (!resolved.hasAnchor) {
      unplaced.push(resolved);
      continue;
    }
    const groupKey = resolved.isBuildingLevel && resolved.buildingId
      ? `building:${resolved.buildingId}`
      : `coord:${resolved.latitude.toFixed(6)},${resolved.longitude.toFixed(6)}`;

    if (!groups.has(groupKey)) {
      groups.set(groupKey, {
        key: groupKey,
        latitude: resolved.latitude,
        longitude: resolved.longitude,
        isBuildingLevel: resolved.isBuildingLevel,
        buildingId: resolved.buildingId,
        buildingName: resolved.buildingName,
        items: [],
      });
    }
    groups.get(groupKey).items.push(resolved);
  }

  const markers = Array.from(groups.values()).map((group) => {
    const primary = group.items[0];
    const count = group.items.length;
    const baseName = group.isBuildingLevel
      ? group.buildingName || primary.targetName
      : primary.targetName;
    const shortLabel =
      count > 1
        ? `${baseName} 통제 ${count}건`
        : group.isBuildingLevel
          ? `${baseName} · ${primary.reason}`
          : `${primary.targetName} · ${primary.reason}`;
    const subLabel =
      count > 1
        ? group.isBuildingLevel
          ? '건물 단위 표시'
          : group.items.map((item) => item.reason).join(', ')
        : group.isBuildingLevel
          ? `${primary.targetName} (건물 단위)`
          : '';
    const ariaLabel = group.items
      .map(
        (item) =>
          `${item.targetName} ${item.reason} 통제${item.isBuildingLevel ? ' (건물 단위 표시)' : ''}`,
      )
      .join(', ');

    return {
      ...group,
      count,
      shortLabel,
      subLabel,
      ariaLabel,
    };
  });

  return { markers, unplaced };
}

export function formatExpiryTimeKst(isoString) {
  const ms = parseIsoMs(isoString);
  if (!Number.isFinite(ms)) return '';
  const kstMs = ms + 9 * 60 * 60 * 1000;
  const d = new Date(kstMs);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${mm} KST`;
}

export function formatRemainingMinutes(isoString, nowMs = Date.now()) {
  const ms = parseIsoMs(isoString);
  if (!Number.isFinite(ms)) return '';
  const diffMs = ms - nowMs;
  if (diffMs <= 0) return '만료됨';
  const mins = Math.ceil(diffMs / 60_000);
  if (mins >= 60) {
    const hours = Math.floor(mins / 60);
    const rem = mins % 60;
    return rem > 0 ? `약 ${hours}시간 ${rem}분 남음` : `약 ${hours}시간 남음`;
  }
  return `약 ${mins}분 남음`;
}

export function buildTargetOptionLabel(item, targetType, nodesById = {}) {
  if (!item) return '';
  if (targetType === 'node') {
    const floor = formatFloor(item.floor);
    const buildingId = getNodeBuildingId(item);
    const building =
      buildingId && Object.hasOwn(BUILDING_NAMES, buildingId) ? BUILDING_NAMES[buildingId] : '';
    const parts = [item.name || item.id];
    if (floor && !String(item.name || '').includes(`${item.floor}층`)) {
      parts.push(floor);
    } else if (building && !String(item.name || '').includes(building)) {
      parts.push(building);
    }
    return parts.join(' · ');
  }
  if (item.name) return item.name;
  const fromName = nodesById[item.from]?.name || item.from || '';
  const toName = nodesById[item.to]?.name || item.to || '';
  return fromName && toName ? `${fromName} → ${toName}` : item.id;
}

export function buildDisambiguatedTargetLabels(items, targetType, nodesById = {}) {
  const labels = new Map();
  if (!Array.isArray(items) || items.length === 0) return labels;

  const entries = [];
  const counts = new Map();
  for (const item of items) {
    if (!item || typeof item.id !== 'string' || !item.id) continue;
    const baseLabel = buildTargetOptionLabel(item, targetType, nodesById);
    entries.push({ item, baseLabel });
    counts.set(baseLabel, (counts.get(baseLabel) || 0) + 1);
  }

  for (const { item, baseLabel } of entries) {
    if (targetType === 'edge' && counts.get(baseLabel) > 1) {
      const fromName = String(nodesById[item.from]?.name || '').trim();
      const toName = String(nodesById[item.to]?.name || '').trim();
      if (fromName && toName) {
        labels.set(item.id, `${baseLabel} (${fromName} → ${toName})`);
        continue;
      }
    }
    labels.set(item.id, baseLabel);
  }

  return labels;
}
