import { BUILDING_NAMES, formatFloor, getNodeBuildingId, hasCoordinates } from './portals.js';

export const REPORT_REASONS = ['폐쇄', '고장', '공사', '침수'];
export const REPORT_TARGET_TYPES = ['node', 'edge'];
export const BLOCKS_POLL_INTERVAL_MS = 20_000;
export const REPORT_TTL_HOURS = 2;
export const REPORT_RETENTION_HOURS = 24;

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

export function getReportRetainedUntilMs(block) {
  if (!block || typeof block !== 'object') return Number.NaN;
  const retainedMs = parseIsoMs(block.retained_until);
  if (Number.isFinite(retainedMs)) return retainedMs;
  return parseIsoMs(block.expires_at);
}

export function isReportRetained(block, nowMs = Date.now()) {
  if (!block || typeof block !== 'object') return false;
  if (!isValidReportPayload(block)) return false;
  const retainedUntilMs = getReportRetainedUntilMs(block);
  return Number.isFinite(retainedUntilMs) && retainedUntilMs > nowMs;
}

export function getReportPhase(block, nowMs = Date.now()) {
  if (!isReportRetained(block, nowMs)) return 'expired';
  if (
    (typeof block.resolved_at === 'string' && block.resolved_at.trim()) ||
    block.status === 'resolved'
  ) {
    return 'resolved';
  }
  const expiresMs = parseIsoMs(block.expires_at);
  if (Number.isFinite(expiresMs) && expiresMs > nowMs) return 'active';
  return 'advisory';
}

export function isBlockActive(block, nowMs = Date.now()) {
  return getReportPhase(block, nowMs) === 'active';
}

function reportSortTimestampMs(block) {
  const reportedMs = parseIsoMs(block?.reported_at);
  if (Number.isFinite(reportedMs)) return reportedMs;
  const expiresMs = parseIsoMs(block?.expires_at);
  if (Number.isFinite(expiresMs)) return expiresMs;
  return 0;
}

export function filterRetainedReports(blocks, nowMs = Date.now()) {
  if (!Array.isArray(blocks) || blocks.length === 0) return [];
  const seen = new Set();
  const retained = [];
  for (const block of blocks) {
    const phase = getReportPhase(block, nowMs);
    if (phase === 'expired') continue;
    const dedupeKey = block.id || blockKey(block);
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    retained.push({ ...block, phase });
  }
  retained.sort((a, b) => reportSortTimestampMs(b) - reportSortTimestampMs(a));
  return retained;
}

export function filterActiveBlocks(blocks, nowMs = Date.now()) {
  return filterRetainedReports(blocks, nowMs).filter((block) => block.phase === 'active');
}

export function filterAdvisoryReports(blocks, nowMs = Date.now()) {
  return filterRetainedReports(blocks, nowMs).filter((block) => block.phase === 'advisory');
}

export function filterResolvedReports(blocks, nowMs = Date.now()) {
  return filterRetainedReports(blocks, nowMs).filter((block) => block.phase === 'resolved');
}

export function filterUnresolvedReports(blocks, nowMs = Date.now()) {
  return filterRetainedReports(blocks, nowMs).filter(
    (block) => block.phase === 'active' || block.phase === 'advisory',
  );
}

export function mergeReportIntoBlocks(blocks, report, nowMs = Date.now()) {
  const current = filterRetainedReports(blocks, nowMs);
  if (!isReportRetained(report, nowMs)) return current;
  const incomingKey = blockKey(report);
  const filtered = current.filter(
    (item) => (report.id ? item.id !== report.id : true) && blockKey(item) !== incomingKey,
  );
  return filterRetainedReports([...filtered, report], nowMs);
}

export function applyResolvedReports(blocks, resolvedList, nowMs = Date.now()) {
  const current = filterRetainedReports(blocks, nowMs);
  const resolvedItems = Array.isArray(resolvedList) ? resolvedList : [];
  if (resolvedItems.length === 0) return current;

  let next = [...current];
  for (const resolved of resolvedItems) {
    if (!resolved || typeof resolved !== 'object' || !isValidReportPayload(resolved)) continue;
    const resolvedKey = blockKey(resolved);
    next = next.filter(
      (item) => (resolved.id ? item.id !== resolved.id : true) && blockKey(item) !== resolvedKey,
    );
    if (isReportRetained(resolved, nowMs)) {
      next.push(resolved);
    }
  }
  return filterRetainedReports(next, nowMs);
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
  const retained = filterRetainedReports(blocks, nowMs);
  if (retained.length === 0) return null;
  let soonest = Infinity;
  for (const block of retained) {
    if (block.phase === 'active') {
      const expiresMs = parseIsoMs(block.expires_at);
      if (Number.isFinite(expiresMs) && expiresMs > nowMs && expiresMs < soonest) {
        soonest = expiresMs;
      }
    }
    const retainedUntilMs = getReportRetainedUntilMs(block);
    if (Number.isFinite(retainedUntilMs) && retainedUntilMs > nowMs && retainedUntilMs < soonest) {
      soonest = retainedUntilMs;
    }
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
  const unresolved = filterUnresolvedReports(blocks, nowMs);
  const groups = new Map();
  const unplaced = [];

  for (const block of unresolved) {
    const phase = block.phase || getReportPhase(block, nowMs);
    const resolved = { ...resolveBlockMarker(block, lookup), phase };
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
    group.items.sort((a, b) => {
      if (a.phase !== b.phase) return a.phase === 'active' ? -1 : 1;
      return reportSortTimestampMs(b) - reportSortTimestampMs(a);
    });
    const activeCount = group.items.filter((item) => item.phase === 'active').length;
    const advisoryCount = group.items.filter((item) => item.phase === 'advisory').length;
    const hasActive = activeCount > 0;
    const isAdvisoryOnly = !hasActive;
    const primary = group.items[0];
    const count = group.items.length;
    const baseName = group.isBuildingLevel
      ? group.buildingName || primary.targetName
      : primary.targetName;

    let shortLabel;
    let subLabel;
    if (isAdvisoryOnly) {
      shortLabel =
        count > 1
          ? `${baseName} 통제 참고 ${count}건`
          : group.isBuildingLevel
            ? `${baseName} · ${primary.reason}`
            : `${primary.targetName} · ${primary.reason}`;
      subLabel = group.isBuildingLevel ? '건물 단위 · 참고 제보' : '2시간 경과 · 참고 제보';
    } else {
      shortLabel =
        count > 1
          ? `${baseName} 통제 ${count}건`
          : group.isBuildingLevel
            ? `${baseName} · ${primary.reason}`
            : `${primary.targetName} · ${primary.reason}`;
      const baseSubLabel =
        count > 1
          ? group.isBuildingLevel
            ? '건물 단위 표시'
            : group.items.map((item) => item.reason).join(', ')
          : group.isBuildingLevel
            ? `${primary.targetName} (건물 단위)`
            : '';
      subLabel =
        advisoryCount > 0
          ? baseSubLabel
            ? `${baseSubLabel} · 참고 ${advisoryCount}건`
            : `참고 ${advisoryCount}건`
          : baseSubLabel;
    }

    const ariaLabel = group.items
      .map((item) => {
        const phaseDesc =
          item.phase === 'advisory' ? '참고 제보 (자동 제외 종료)' : '통제';
        const buildingSuffix = item.isBuildingLevel ? ' (건물 단위 표시)' : '';
        return `${item.targetName} ${item.reason} ${phaseDesc}${buildingSuffix}`;
      })
      .join(', ');

    return {
      ...group,
      count,
      hasActive,
      isAdvisoryOnly,
      activeCount,
      advisoryCount,
      shortLabel,
      subLabel,
      ariaLabel,
    };
  });

  return { markers, unplaced };
}

export function formatKstClock(isoString) {
  const ms = parseIsoMs(isoString);
  if (!Number.isFinite(ms)) return '';
  const kstMs = ms + 9 * 60 * 60 * 1000;
  const d = new Date(kstMs);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${mm} KST`;
}

export function formatKstHm(isoString) {
  const clock = formatKstClock(isoString);
  return clock ? clock.replace(/\s*KST$/, '') : '';
}

export function formatExpiryTimeKst(isoString) {
  return formatKstClock(isoString);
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
