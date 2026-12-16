export const BUILDING_NAMES = {
  softwareMedia: '소프트웨어ICT관/미디어센터',
  humanity: '인문관',
  business: '상경관',
  education: '사범관',
  lawGraduate: '법학관/대학원동',
  social: '사회과학관',
  engineering1: '제1공학관',
  engineering2: '제2공학관',
  engineering3: '제3공학관',
  international: '국제관',
  beomJung: '범정관',
  library: '퇴계기념중앙도서관',
  hyeDang: '혜당관',
};

export function getNodeBuildingId(node) {
  return node?.buildingId ?? node?.building_id ?? null;
}

export function hasCoordinates(node) {
  return (
    node != null &&
    typeof node.latitude === 'number' &&
    Number.isFinite(node.latitude) &&
    typeof node.longitude === 'number' &&
    Number.isFinite(node.longitude)
  );
}

export function formatFloor(floor) {
  if (typeof floor !== 'number' || !Number.isFinite(floor)) return '';
  if (floor < 0) return `B${Math.abs(floor)}`;
  return `${floor}F`;
}

function resolveBuildingName(buildingId, groupNodes, customNames) {
  if (customNames && Object.hasOwn(customNames, buildingId)) {
    return customNames[buildingId];
  }
  if (Object.hasOwn(BUILDING_NAMES, buildingId)) {
    return BUILDING_NAMES[buildingId];
  }
  const firstName = groupNodes[0]?.name;
  if (typeof firstName === 'string' && firstName.trim()) {
    return firstName.split(/\s+(?:지하\s*\d+층|\d+층|엘리베이터|출입구|복도|계단)/)[0] || buildingId;
  }
  return buildingId;
}

function findEdgeBetween(edges, fromId, toId, preferredIndex) {
  const candidate = edges[preferredIndex];
  if (
    candidate &&
    ((candidate.from === fromId && candidate.to === toId) ||
      (candidate.from === toId && candidate.to === fromId))
  ) {
    return candidate;
  }
  return (
    edges.find(
      (edge) =>
        edge &&
        ((edge.from === fromId && edge.to === toId) ||
          (edge.from === toId && edge.to === fromId)),
    ) || null
  );
}

function pickAnchorNode(groupNodes) {
  const entranceWithCoords = groupNodes.find(
    (node) => node.kind === 'entrance' && hasCoordinates(node),
  );
  const chosen = entranceWithCoords || groupNodes.find((node) => hasCoordinates(node)) || null;
  if (!chosen) return null;
  return {
    nodeId: chosen.id,
    name: chosen.name ?? null,
    kind: chosen.kind ?? null,
    floor: typeof chosen.floor === 'number' && Number.isFinite(chosen.floor) ? chosen.floor : null,
    latitude: chosen.latitude,
    longitude: chosen.longitude,
  };
}

function resolveVia(groupNodes, groupEdges, entryFloor, exitFloor) {
  if (groupEdges.some((edge) => edge.condition === 'elevator')) {
    return 'elevator';
  }
  if (groupEdges.some((edge) => edge.condition === 'stair')) {
    return 'stair';
  }
  if (
    entryFloor != null &&
    exitFloor != null &&
    entryFloor !== exitFloor &&
    groupEdges.some((edge) => edge.condition === 'slope')
  ) {
    return 'slope';
  }
  if (groupEdges.length === 0 && groupNodes.length > 1) {
    if (groupNodes.some((node) => node.kind === 'elevator')) return 'elevator';
    if (groupNodes.some((node) => node.kind === 'stair')) return 'stair';
  }
  return null;
}

/**
 * Group consecutive nodes belonging to the same building into timeline portal items.
 * Handles both `buildingId` (graph JSON / /api/routes) and `building_id` (/api/chat).
 */
export function buildPortals(nodes = [], edges = [], options = {}) {
  if (!Array.isArray(nodes) || nodes.length === 0) return [];
  const safeEdges = Array.isArray(edges) ? edges : [];
  const customNames = options?.buildingNames;

  const groups = [];
  for (let index = 0; index < nodes.length; index += 1) {
    const node = nodes[index];
    const buildingId = getNodeBuildingId(node);
    if (!buildingId) continue;

    const prev = groups.at(-1);
    if (prev && prev.buildingId === buildingId && prev.endIndex === index - 1) {
      prev.nodes.push(node);
      prev.endIndex = index;
    } else {
      groups.push({
        buildingId,
        nodes: [node],
        startIndex: index,
        endIndex: index,
      });
    }
  }

  const visitCounts = new Map();
  return groups.map((group) => {
    const occurrence = (visitCounts.get(group.buildingId) || 0) + 1;
    visitCounts.set(group.buildingId, occurrence);

    const groupEdges = [];
    for (let i = group.startIndex; i < group.endIndex; i += 1) {
      const edge = findEdgeBetween(safeEdges, nodes[i]?.id, nodes[i + 1]?.id, i);
      if (edge) groupEdges.push(edge);
    }

    const floors = group.nodes
      .map((node) => node.floor)
      .filter((floor) => typeof floor === 'number' && Number.isFinite(floor));

    const entryFloor = floors.length > 0 ? floors[0] : null;
    const exitFloor = floors.length > 0 ? floors.at(-1) : null;

    return {
      key: `${group.buildingId}-${occurrence}`,
      buildingId: group.buildingId,
      buildingName: resolveBuildingName(group.buildingId, group.nodes, customNames),
      entryFloor,
      exitFloor,
      via: resolveVia(group.nodes, groupEdges, entryFloor, exitFloor),
      anchor: pickAnchorNode(group.nodes),
      edgeIds: groupEdges.map((edge) => edge.id).filter(Boolean),
    };
  });
}
