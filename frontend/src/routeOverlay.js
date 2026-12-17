import { formatFloor, getNodeBuildingId, hasCoordinates } from './portals.js';

export function routeExceptionLabel(edge) {
  if (!edge || edge.is_exception !== true) return null;
  if (edge.kind === 'outdoorPath') {
    return edge.condition === 'stair' ? '예외 실외 계단 구간' : '예외 실외 구간';
  }
  return edge.condition === 'stair' ? '예외 계단 구간' : null;
}

export const SVG_VIEWBOX = { width: 1060, height: 960 };

/**
 * Project WGS84 coordinates onto the 1060x960 SVG schematic viewBox.
 */
export function svgPosition(node) {
  return {
    x: 80 + (node.longitude - 127.125) * 175000,
    y: 70 + (37.3235 - node.latitude) * 180000,
  };
}

function resolveTraversalVia(edges, fallbackNodes = []) {
  if (edges.some((e) => e.condition === 'elevator')) return 'elevator';
  if (edges.some((e) => e.condition === 'stair')) return 'stair';
  if (edges.some((e) => e.condition === 'slope')) return 'slope';
  if (fallbackNodes.some((n) => n.kind === 'elevator')) return 'elevator';
  if (fallbackNodes.some((n) => n.kind === 'stair')) return 'stair';
  return null;
}

/**
 * Build mappable route segments without inventing coordinates for unmapped indoor nodes.
 * - Outdoor mapped edges stay solid segments (`kind: 'outdoor'`).
 * - Indoor edges (whether directly between mapped entrances or spanning unmapped
 *   interior hall/elevator nodes) become schematic dotted segments (`kind: 'indoor'`)
 *   connecting the real mapped entry and exit coordinates in traversal order.
 */
export function buildRouteSegments(nodes = [], edges = []) {
  if (!Array.isArray(nodes) || nodes.length < 2 || !Array.isArray(edges) || edges.length === 0) {
    return [];
  }

  const segments = [];
  let i = 0;

  while (i < edges.length) {
    const edge = edges[i];
    const from = nodes[i];
    const to = nodes[i + 1];
    if (!edge || !from || !to) {
      i += 1;
      continue;
    }

    if (edge.kind === 'indoorPath') {
      if (!hasCoordinates(from)) {
        i += 1;
        continue;
      }

      if (hasCoordinates(to)) {
        const highlightedException = Boolean(routeExceptionLabel(edge));
        segments.push({
          id: `seg-${i}-${edge.id || `${from.id}-${to.id}`}`,
          kind: 'indoor',
          nodes: [from, to],
          highlightedException,
          hasUnmappedInterior: false,
          via: edge.condition === 'elevator' ? 'elevator' : edge.condition === 'stair' ? 'stair' : null,
          entryFloor: typeof from.floor === 'number' ? from.floor : null,
          exitFloor: typeof to.floor === 'number' ? to.floor : null,
          buildingId:
            getNodeBuildingId(from) && getNodeBuildingId(from) === getNodeBuildingId(to)
              ? getNodeBuildingId(from)
              : null,
          edgeIds: edge.id ? [edge.id] : [],
        });
        i += 1;
        continue;
      }

      // Walk across consecutive indoor edges through unmapped nodes until the next mapped node.
      const spanEdges = [edge];
      const interiorNodes = [to];
      let j = i + 1;
      let exitNode = null;

      while (j < edges.length) {
        const nextEdge = edges[j];
        const nextNode = nodes[j + 1];
        if (!nextEdge || nextEdge.kind !== 'indoorPath' || !nextNode) {
          break;
        }
        spanEdges.push(nextEdge);
        if (hasCoordinates(nextNode)) {
          exitNode = nextNode;
          break;
        }
        interiorNodes.push(nextNode);
        j += 1;
      }

      if (exitNode) {
        const highlightedException = spanEdges.some((e) => Boolean(routeExceptionLabel(e)));
        segments.push({
          id: `seg-${i}-${spanEdges[0]?.id || from.id}-to-${exitNode.id}`,
          kind: 'indoor',
          nodes: [from, exitNode],
          highlightedException,
          hasUnmappedInterior: true,
          via: resolveTraversalVia(spanEdges, interiorNodes),
          entryFloor: typeof from.floor === 'number' ? from.floor : null,
          exitFloor: typeof exitNode.floor === 'number' ? exitNode.floor : null,
          buildingId: getNodeBuildingId(from) || getNodeBuildingId(exitNode) || null,
          edgeIds: spanEdges.map((e) => e.id).filter(Boolean),
        });
        i = j + 1;
      } else {
        i = j;
      }
      continue;
    }

    // Outdoor segment: require both endpoints to have real coordinates.
    if (!hasCoordinates(from) || !hasCoordinates(to)) {
      i += 1;
      continue;
    }

    const highlightedException = Boolean(routeExceptionLabel(edge));
    const prev = segments.at(-1);
    if (
      prev &&
      prev.kind === 'outdoor' &&
      prev.highlightedException === highlightedException &&
      prev.nodes.at(-1)?.id === from.id
    ) {
      prev.nodes.push(to);
      if (edge.id) prev.edgeIds.push(edge.id);
    } else {
      segments.push({
        id: `seg-${i}-${edge.id || `${from.id}-${to.id}`}`,
        kind: 'outdoor',
        nodes: [from, to],
        highlightedException,
        hasUnmappedInterior: false,
        via: null,
        entryFloor: null,
        exitFloor: null,
        buildingId: null,
        edgeIds: edge.id ? [edge.id] : [],
      });
    }
    i += 1;
  }

  return segments;
}

/**
 * Compute midpoint arrows for route segments in SVG or screen coordinates.
 * Returns { id, kind, highlightedException, x, y, angleDeg } for each arrow.
 */
export function buildSegmentArrows(segments = [], projectFn = svgPosition, minLengthPx = 18) {
  const arrows = [];
  for (const seg of segments) {
    const mappedNodes = (seg.nodes || []).filter(hasCoordinates);
    const pts = mappedNodes.map(projectFn);
    if (pts.length < 2) continue;

    if (seg.kind === 'indoor') {
      const na = mappedNodes[0];
      const nb = mappedNodes.at(-1);
      const a = pts[0];
      const b = pts.at(-1);
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len = Math.hypot(dx, dy);
      if (len < minLengthPx) continue;
      arrows.push({
        id: `${seg.id}-arrow-0`,
        kind: 'indoor',
        highlightedException: seg.highlightedException,
        x: (a.x + b.x) / 2,
        y: (a.y + b.y) / 2,
        latitude: (na.latitude + nb.latitude) / 2,
        longitude: (na.longitude + nb.longitude) / 2,
        angleDeg: (Math.atan2(dy, dx) * 180) / Math.PI,
      });
    } else {
      // Place subtle directional arrows along outdoor sub-segments that are long enough.
      for (let idx = 0; idx < pts.length - 1; idx += 1) {
        const na = mappedNodes[idx];
        const nb = mappedNodes[idx + 1];
        const a = pts[idx];
        const b = pts[idx + 1];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const len = Math.hypot(dx, dy);
        if (len < Math.max(minLengthPx * 2, 42)) continue;
        arrows.push({
          id: `${seg.id}-arrow-${idx}`,
          kind: 'outdoor',
          highlightedException: seg.highlightedException,
          x: (a.x + b.x) / 2,
          y: (a.y + b.y) / 2,
          latitude: (na.latitude + nb.latitude) / 2,
          longitude: (na.longitude + nb.longitude) / 2,
          angleDeg: (Math.atan2(dy, dx) * 180) / Math.PI,
        });
      }
    }
  }
  return arrows;
}

function formatPortalFloorSpan(portal) {
  const entry = formatFloor(portal.entryFloor);
  const exit = formatFloor(portal.exitFloor);
  if (entry && exit) {
    return entry === exit ? entry : `${entry}→${exit}`;
  }
  return entry || exit || '';
}

function formatPortalViaLabel(portal) {
  const span = formatPortalFloorSpan(portal);
  if (portal.via === 'elevator') {
    return span ? `엘리베이터 ${span}` : '엘리베이터';
  }
  if (portal.via === 'stair') {
    return span ? `계단 ${span}` : '계단';
  }
  if (portal.via === 'slope') {
    return span ? `경사 ${span}` : '경사 이동';
  }
  return span || '';
}

function buildPortalNodeGroups(nodes = [], portals = []) {
  const groups = [];
  let cursor = 0;
  for (const portal of portals) {
    const matchedNodes = [];
    let started = false;
    while (cursor < nodes.length) {
      const node = nodes[cursor];
      if (getNodeBuildingId(node) === portal.buildingId) {
        started = true;
        matchedNodes.push(node);
        cursor += 1;
      } else if (started) {
        break;
      } else {
        cursor += 1;
      }
    }
    groups.push({ portal, nodes: matchedNodes });
  }
  return groups;
}

function estimateTextWidthPx(text, fontSize = 11) {
  let width = 0;
  for (const ch of Array.from(text || '')) {
    const code = ch.codePointAt(0) || 0;
    if (code >= 0x1100) {
      width += fontSize * 0.98;
    } else if (ch === ' ') {
      width += fontSize * 0.32;
    } else {
      width += fontSize * 0.62;
    }
  }
  return width;
}

function estimateBadgeDimensions(text, { subLabel = null, hasVia = false, isEndpoint = false } = {}) {
  const mainW = estimateTextWidthPx(text, 11);
  const subW = subLabel ? estimateTextWidthPx(subLabel, 9.5) : 0;
  const iconPad = isEndpoint ? 32 : hasVia ? 30 : 24;
  const width = Math.max(68, Math.min(270, Math.ceil(Math.max(mainW, subW) + iconPad)));
  const height = subLabel ? 38 : 26;
  return { width, height };
}

function offsetBoxForPlacement(cx, cy, width, height, placement, gap = 12) {
  switch (placement) {
    case 'top':
      return { left: cx - width / 2, top: cy - height - gap, right: cx + width / 2, bottom: cy - gap, anchorX: cx, anchorY: cy - gap, placement };
    case 'bottom':
      return { left: cx - width / 2, top: cy + gap, right: cx + width / 2, bottom: cy + height + gap, anchorX: cx, anchorY: cy + gap, placement };
    case 'right':
      return { left: cx + gap, top: cy - height / 2, right: cx + width + gap, bottom: cy + height / 2, anchorX: cx + gap, anchorY: cy, placement };
    case 'left':
      return { left: cx - width - gap, top: cy - height / 2, right: cx - gap, bottom: cy + height / 2, anchorX: cx - gap, anchorY: cy, placement };
    case 'center':
    default:
      return { left: cx - width / 2, top: cy - height / 2, right: cx + width / 2, bottom: cy + height / 2, anchorX: cx, anchorY: cy, placement: 'center' };
  }
}

function boxesOverlap(a, b, pad = 6) {
  return !(
    a.right + pad <= b.left ||
    b.right + pad <= a.left ||
    a.bottom + pad <= b.top ||
    b.bottom + pad <= a.top
  );
}

/**
 * Build screen-space decluttered and collision-resolved badges and junction visibility
 * from route data + 03 portals + current zoom/focus state.
 *
 * `projectToScreen` takes a coordinate node `{ latitude, longitude }` and returns `{ x, y }` in CSS pixels.
 */
export function buildRouteVisualModel({
  route,
  startId,
  endId,
  activeItem = null,
  isZoomedIn = false,
  showEntrances = true,
  filter = 'all',
  hoveredNodeId = null,
  focusedNodeId = null,
  projectToScreen,
  routeNames = {},
}) {
  if (!route || !Array.isArray(route.nodes) || route.nodes.length === 0) {
    return {
      segments: [],
      badges: [],
      junctions: [],
      unmappedPortals: [],
    };
  }

  const nodes = route.nodes;
  const segments = Array.isArray(route.mapSegments)
    ? route.mapSegments
    : buildRouteSegments(nodes, route.edges || []);
  const portals = Array.isArray(route.portals) ? route.portals : [];
  const startNode = nodes[0];
  const endNode = nodes.at(-1);
  const nameOf = (n) => routeNames[n.id]?.name || n.name || n.id;

  const placedBoxes = [];
  const badges = [];
  const unmappedPortals = [];

  const tryPlaceBadge = (candidate, placements = ['top', 'bottom', 'right', 'left']) => {
    const pt = projectToScreen(candidate.coordNode);
    if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return null;
    const { width, height } = estimateBadgeDimensions(candidate.label, {
      subLabel: candidate.subLabel,
      hasVia: Boolean(candidate.via || candidate.kind === 'entrance' || candidate.kind === 'floor-change'),
      isEndpoint: candidate.kind === 'endpoint',
    });

    for (const placement of placements) {
      const box = offsetBoxForPlacement(pt.x, pt.y, width, height, placement, candidate.gap ?? 14);
      const collides = placedBoxes.some((existing) => boxesOverlap(box, existing, 5));
      if (!collides || candidate.force) {
        placedBoxes.push(box);
        return { ...candidate, placement: box.placement, box };
      }
    }
    return null;
  };

  // 1. Endpoints A and B (highest priority, never suppressed)
  if (hasCoordinates(startNode)) {
    const sameEndpoint = nodes.length === 1 || startNode.id === endNode?.id;
    const placed = tryPlaceBadge(
      {
        id: `endpoint-a-${startNode.id}`,
        kind: 'endpoint',
        role: sameEndpoint ? 'both' : 'start',
        badgeLetter: sameEndpoint ? 'A·B' : 'A',
        label: nameOf(startNode),
        coordNode: startNode,
        nodeId: startNode.id,
        force: true,
        gap: 14,
        priority: 100,
      },
      ['top', 'right', 'left', 'bottom'],
    );
    if (placed) badges.push(placed);
  }

  if (endNode && endNode.id !== startNode?.id && hasCoordinates(endNode)) {
    const placed = tryPlaceBadge(
      {
        id: `endpoint-b-${endNode.id}`,
        kind: 'endpoint',
        role: 'end',
        badgeLetter: 'B',
        label: nameOf(endNode),
        coordNode: endNode,
        nodeId: endNode.id,
        force: true,
        gap: 14,
        priority: 100,
      },
      ['bottom', 'top', 'right', 'left'],
    );
    if (placed) badges.push(placed);
  }

  // 2. Portal badges (active portal first, then remaining portals)
  const portalGroups = buildPortalNodeGroups(nodes, portals);
  const orderedGroups = [...portalGroups].sort((a, b) => {
    const aActive = activeItem?.key === a.portal.key ? 1 : 0;
    const bActive = activeItem?.key === b.portal.key ? 1 : 0;
    return bActive - aActive;
  });

  for (const { portal, nodes: groupNodes } of orderedGroups) {
    const isActive = activeItem?.key === portal.key;
    const mappedGroupNodes = groupNodes.filter(hasCoordinates);
    const entryNode = mappedGroupNodes[0] || (hasCoordinates(portal.anchor) ? portal.anchor : null);
    const exitNode =
      mappedGroupNodes.length > 1 && mappedGroupNodes.at(-1).id !== entryNode?.id
        ? mappedGroupNodes.at(-1)
        : null;
    const hasUnmappedElevator = groupNodes.some(
      (n) => n.kind === 'elevator' && !hasCoordinates(n),
    );

    if (!entryNode) {
      unmappedPortals.push({
        key: portal.key,
        buildingId: portal.buildingId,
        buildingName: portal.buildingName,
        floorSpan: formatPortalFloorSpan(portal),
        via: portal.via,
        viaLabel: formatPortalViaLabel(portal),
        isActive,
      });
      continue;
    }

    const entryFloorText = formatFloor(portal.entryFloor);
    const exitFloorText = formatFloor(portal.exitFloor);
    const viaLabel = formatPortalViaLabel(portal);
    const isFloorChange =
      portal.entryFloor != null &&
      portal.exitFloor != null &&
      portal.entryFloor !== portal.exitFloor;

    let spanPx = 0;
    if (entryNode && exitNode) {
      const p1 = projectToScreen(entryNode);
      const p2 = projectToScreen(exitNode);
      if (p1 && p2) spanPx = Math.hypot(p2.x - p1.x, p2.y - p1.y);
    }

    // Separate white entry/exit + gradient floor-change badges require zoomed-in/active focus
    // AND enough pixel separation between entry and exit (e.g. social 18.4m stays combined).
    const canTryExpandedBadges =
      Boolean(exitNode) &&
      (isZoomedIn || isActive) &&
      (isActive || filter !== 'junction') &&
      spanPx >= 86;

    const portalPlaced = [];
    let usedExpanded = false;

    if (canTryExpandedBadges) {
      const savedLen = placedBoxes.length;
      const entryOccupiedByEndpoint =
        entryNode.id === startId || entryNode.id === endId;
      const exitOccupiedByEndpoint =
        exitNode.id === startId || exitNode.id === endId;

      const entryBadge = !entryOccupiedByEndpoint
        ? tryPlaceBadge(
            {
              id: `portal-entry-${portal.key}`,
              kind: 'entrance',
              role: 'entry',
              portalKey: portal.key,
              buildingName: portal.buildingName,
              label: entryFloorText
                ? `${portal.buildingName} ${entryFloorText} 진입`
                : `${portal.buildingName} 진입`,
              coordNode: entryNode,
              nodeId: entryNode.id,
              isActive,
              gap: 12,
              priority: isActive ? 92 : 72,
            },
            ['top', 'left', 'right', 'bottom'],
          )
        : null;

      const exitBadge = !exitOccupiedByEndpoint
        ? tryPlaceBadge(
            {
              id: `portal-exit-${portal.key}`,
              kind: 'entrance',
              role: 'exit',
              portalKey: portal.key,
              buildingName: portal.buildingName,
              label: exitFloorText
                ? `${portal.buildingName} ${exitFloorText} 진출`
                : `${portal.buildingName} 진출`,
              coordNode: exitNode,
              nodeId: exitNode.id,
              isActive,
              gap: 12,
              priority: isActive ? 91 : 71,
            },
            ['bottom', 'right', 'left', 'top'],
          )
        : null;

      // Gradient floor-change badge anchored along the real-coordinate midpoint WITHOUT
      // placing any fake coordinate pin/dot, explicitly tagged as building guidance if unmapped.
      let floorChangeBadge = null;
      if (viaLabel && (portal.via === 'elevator' || isFloorChange)) {
        const midpointCoord = {
          latitude: (entryNode.latitude + exitNode.latitude) / 2,
          longitude: (entryNode.longitude + exitNode.longitude) / 2,
        };
        floorChangeBadge = tryPlaceBadge(
          {
            id: `portal-via-${portal.key}`,
            kind: 'floor-change',
            via: portal.via,
            portalKey: portal.key,
            buildingName: portal.buildingName,
            label: viaLabel,
            subLabel: hasUnmappedElevator ? '건물 안내 · 승강기 좌표 미확인' : '수직 이동',
            coordNode: midpointCoord,
            nodeId: entryNode.id,
            isActive,
            isSchematicMidpoint: true,
            hasUnmappedElevator,
            gap: 12,
            priority: isActive ? 90 : 70,
          },
          ['top', 'bottom', 'right', 'left'],
        );
      }

      const entryOk = entryOccupiedByEndpoint || Boolean(entryBadge);
      const exitOk = exitOccupiedByEndpoint || Boolean(exitBadge);
      const viaOk = !viaLabel || !(portal.via === 'elevator' || isFloorChange) || Boolean(floorChangeBadge);

      if (entryOk && exitOk && viaOk) {
        if (entryBadge) portalPlaced.push(entryBadge);
        if (exitBadge) portalPlaced.push(exitBadge);
        if (floorChangeBadge) portalPlaced.push(floorChangeBadge);
        usedExpanded = true;
      } else {
        // Rollback partial placements and fall back to a clean combined building badge.
        placedBoxes.length = savedLen;
      }
    }

    if (!usedExpanded) {
      const anchorNode = entryNode;
      const anchorIsEndpoint = anchorNode.id === startId || anchorNode.id === endId;
      const floorSpan = formatPortalFloorSpan(portal);
      const shouldShowCombined =
        !anchorIsEndpoint && (isActive || filter !== 'junction' || isZoomedIn);

      if (shouldShowCombined) {
        const combinedKind =
          portal.via === 'elevator'
            ? 'portal-combined-elevator'
            : portal.via === 'stair'
              ? 'portal-combined-stair'
              : 'entrance';
        const combinedLabel = exitNode && floorSpan
          ? `${portal.buildingName} ${floorSpan}`
          : floorSpan
            ? `${portal.buildingName} ${floorSpan}`
            : portal.buildingName;
        const combinedSub =
          isActive && portal.via === 'elevator'
            ? `${exitNode ? `${entryFloorText} 진입 → ${exitFloorText} 진출 · ` : ''}${hasUnmappedElevator ? '승강기 건물 안내' : '엘리베이터'}`
            : isActive && exitNode && entryFloorText && exitFloorText
              ? `${entryFloorText} 진입 → ${exitFloorText} 진출`
              : null;

        const combinedBadge = tryPlaceBadge(
          {
            id: `portal-combined-${portal.key}`,
            kind: combinedKind,
            via: portal.via,
            portalKey: portal.key,
            buildingName: portal.buildingName,
            label: combinedLabel,
            subLabel: combinedSub,
            coordNode: anchorNode,
            nodeId: anchorNode.id,
            isActive,
            hasUnmappedElevator,
            force: isActive,
            gap: 12,
            priority: isActive ? 95 : 70,
          },
          ['top', 'right', 'bottom', 'left'],
        );
        if (combinedBadge) portalPlaced.push(combinedBadge);
      } else if (anchorIsEndpoint && viaLabel && (portal.via === 'elevator' || isFloorChange)) {
        const floorBadge = tryPlaceBadge(
          {
            id: `portal-via-endpoint-${portal.key}`,
            kind: 'floor-change',
            via: portal.via,
            portalKey: portal.key,
            buildingName: portal.buildingName,
            label: viaLabel,
            subLabel: hasUnmappedElevator ? '건물 안내 · 승강기 좌표 미확인' : '수직 이동',
            coordNode: anchorNode,
            nodeId: anchorNode.id,
            isActive,
            hasUnmappedElevator,
            gap: 18,
            priority: isActive ? 90 : 70,
          },
          ['bottom', 'right', 'left', 'top'],
        );
        if (floorBadge) portalPlaced.push(floorBadge);
      }
    }

    badges.push(...portalPlaced);
  }

  // 3. Detail junctions (intermediate outdoorPath nodes) and entrance dots
  const junctions = [];
  const seenNodeIds = new Set();
  for (const node of nodes) {
    if (!hasCoordinates(node) || seenNodeIds.has(node.id)) continue;
    seenNodeIds.add(node.id);
    if (node.id === startId || node.id === endId) continue;

    const isJunction = node.kind === 'outdoorPath';
    const isHoveredOrFocused = hoveredNodeId === node.id || focusedNodeId === node.id;

    let showLabel = false;
    if (isHoveredOrFocused) {
      showLabel = true;
    } else if (isJunction) {
      const allowedByFilter = filter === 'all' || filter === 'junction';
      const zoomReveal = isZoomedIn && allowedByFilter;
      const explicitFilterReveal = filter === 'junction' || (showEntrances && allowedByFilter);
      if (zoomReveal || explicitFilterReveal) {
        const placed = tryPlaceBadge(
          {
            id: `junction-label-${node.id}`,
            kind: 'junction',
            label: nameOf(node),
            coordNode: node,
            nodeId: node.id,
            gap: 10,
            priority: 40,
          },
          ['top', 'right', 'bottom', 'left'],
        );
        if (placed) {
          showLabel = true;
          badges.push(placed);
        }
      }
    }

    junctions.push({
      id: node.id,
      name: nameOf(node),
      kind: node.kind,
      floor: node.floor ?? null,
      buildingId: getNodeBuildingId(node),
      latitude: node.latitude,
      longitude: node.longitude,
      showHoverLabel: isHoveredOrFocused,
      hasDeclutteredLabel: showLabel,
    });
  }

  return {
    segments,
    badges,
    junctions,
    unmappedPortals,
  };
}
