import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPortals } from '../src/portals.js';
import {
  buildRouteSegments,
  buildRouteVisualModel,
  buildSegmentArrows,
  svgPosition,
} from '../src/routeOverlay.js';

const c = (latitude, longitude) => ({ latitude, longitude });

function buildSampleDentalToBearRoute() {
  const nodes = [
    { id: 'dentalJc', name: '치과대학 분기점', buildingId: null, floor: null, kind: 'outdoorPath', ...c(37.322071, 127.125425) },
    { id: 'socialEntranceF1', name: '사회과학관 1층 출입구', buildingId: 'social', floor: 1, kind: 'entrance', ...c(37.321479, 127.125443) },
    { id: 'socialF1Hall', name: '사회과학관 1층 복도', buildingId: 'social', floor: 1, kind: 'hall' },
    { id: 'socialElevator', name: '사회과학관 엘리베이터', buildingId: 'social', floor: null, kind: 'elevator' },
    { id: 'socialF2Hall', name: '사회과학관 2층 복도', buildingId: 'social', floor: 2, kind: 'hall' },
    { id: 'socialEntranceF2', name: '사회과학관 2층 출입구', buildingId: 'social', floor: 2, kind: 'entrance', ...c(37.321366, 127.125596) },
    { id: 'engineering1EntranceF1', name: '제1공학관 1층 출입구', buildingId: 'engineering1', floor: 1, kind: 'entrance', ...c(37.321122, 127.125936) },
    { id: 'engineering1F1Hall', name: '제1공학관 1층 복도', buildingId: 'engineering1', floor: 1, kind: 'hall' },
    { id: 'engineering1Elevator', name: '제1공학관 엘리베이터', buildingId: 'engineering1', floor: null, kind: 'elevator' },
    { id: 'engineering1F4Hall', name: '제1공학관 4층 복도', buildingId: 'engineering1', floor: 4, kind: 'hall' },
    { id: 'engineering1EntranceF4', name: '제1공학관 4층 출입구', buildingId: 'engineering1', floor: 4, kind: 'entrance', ...c(37.320785, 127.125612) },
    { id: 'engineering2EntranceF3', name: '제2공학관 3층 출입구', buildingId: 'engineering2', floor: 3, kind: 'entrance', ...c(37.320422, 127.126071) },
    { id: 'engineering3EntranceF2', name: '제3공학관 2층 출입구', buildingId: 'engineering3', floor: 2, kind: 'entrance', ...c(37.320036, 127.126530) },
    { id: 'hyeDangEngineering3Jc', name: '혜당관 제3공학관 분기점', buildingId: null, floor: null, kind: 'outdoorPath', ...c(37.320422, 127.127419) },
    { id: 'bearStatue', name: '곰상(평화의광장)', buildingId: null, floor: null, kind: 'outdoorPath', ...c(37.319954, 127.128936) },
  ];
  const edges = [
    { id: 'e1', from: 'dentalJc', to: 'socialEntranceF1', kind: 'outdoorPath', condition: 'slope' },
    { id: 'e2', from: 'socialEntranceF1', to: 'socialF1Hall', kind: 'indoorPath', condition: 'flat' },
    { id: 'e3', from: 'socialF1Hall', to: 'socialElevator', kind: 'indoorPath', condition: 'elevator' },
    { id: 'e4', from: 'socialElevator', to: 'socialF2Hall', kind: 'indoorPath', condition: 'elevator' },
    { id: 'e5', from: 'socialF2Hall', to: 'socialEntranceF2', kind: 'indoorPath', condition: 'flat' },
    { id: 'e6', from: 'socialEntranceF2', to: 'engineering1EntranceF1', kind: 'outdoorPath', condition: 'flat' },
    { id: 'e7', from: 'engineering1EntranceF1', to: 'engineering1F1Hall', kind: 'indoorPath', condition: 'flat' },
    { id: 'e8', from: 'engineering1F1Hall', to: 'engineering1Elevator', kind: 'indoorPath', condition: 'elevator' },
    { id: 'e9', from: 'engineering1Elevator', to: 'engineering1F4Hall', kind: 'indoorPath', condition: 'elevator' },
    { id: 'e10', from: 'engineering1F4Hall', to: 'engineering1EntranceF4', kind: 'indoorPath', condition: 'flat' },
    { id: 'e11', from: 'engineering1EntranceF4', to: 'engineering2EntranceF3', kind: 'indoorPath', condition: 'flat' },
    { id: 'e12', from: 'engineering2EntranceF3', to: 'engineering3EntranceF2', kind: 'indoorPath', condition: 'flat' },
    { id: 'e13', from: 'engineering3EntranceF2', to: 'hyeDangEngineering3Jc', kind: 'outdoorPath', condition: 'flat' },
    { id: 'e14', from: 'hyeDangEngineering3Jc', to: 'bearStatue', kind: 'outdoorPath', condition: 'flat' },
  ];
  return {
    nodes,
    edges,
    portals: buildPortals(nodes, edges),
  };
}

function boxesOverlap(a, b) {
  return !(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top);
}

test('buildRouteSegments distinguishes outdoor solid and indoor schematic segments without inventing coordinates', () => {
  const { nodes, edges } = buildSampleDentalToBearRoute();
  const segments = buildRouteSegments(nodes, edges);

  const outdoor = segments.filter((s) => s.kind === 'outdoor');
  const indoor = segments.filter((s) => s.kind === 'indoor');

  assert.equal(outdoor.length, 3);
  assert.equal(indoor.length, 4);

  // Indoor segments never include unmapped hall/elevator nodes
  for (const seg of indoor) {
    assert.equal(seg.nodes.length, 2);
    assert.ok(Number.isFinite(seg.nodes[0].latitude));
    assert.ok(Number.isFinite(seg.nodes[1].latitude));
  }

  assert.equal(indoor[0].nodes[0].id, 'socialEntranceF1');
  assert.equal(indoor[0].nodes[1].id, 'socialEntranceF2');
  assert.equal(indoor[0].via, 'elevator');
  assert.equal(indoor[0].hasUnmappedInterior, true);

  assert.equal(indoor[1].nodes[0].id, 'engineering1EntranceF1');
  assert.equal(indoor[1].nodes[1].id, 'engineering1EntranceF4');
  assert.equal(indoor[1].via, 'elevator');

  assert.equal(indoor[2].nodes[0].id, 'engineering1EntranceF4');
  assert.equal(indoor[2].nodes[1].id, 'engineering2EntranceF3');
  assert.equal(indoor[2].hasUnmappedInterior, false);
});

test('buildSegmentArrows reverses travel direction by 180 degrees for reverse routes', () => {
  const forward = buildSampleDentalToBearRoute();
  const forwardSegs = buildRouteSegments(forward.nodes, forward.edges);
  const forwardArrows = buildSegmentArrows(forwardSegs, svgPosition, 10);

  const revNodes = [...forward.nodes].reverse();
  const revEdges = [...forward.edges]
    .reverse()
    .map((e) => ({ ...e, from: e.to, to: e.from }));
  const reverseSegs = buildRouteSegments(revNodes, revEdges);
  const reverseArrows = buildSegmentArrows(reverseSegs, svgPosition, 10);

  const fEng1 = forwardArrows.find((a) => a.id.includes('e7'));
  const rEng1 = reverseArrows.find((a) => a.id.includes('e10'));
  assert.ok(fEng1 && rEng1);

  const delta = Math.abs((((fEng1.angleDeg - rEng1.angleDeg) % 360) + 360) % 360);
  assert.ok(Math.abs(delta - 180) < 0.5, `Expected ~180deg flip, got ${delta}`);
});

test('buildRouteVisualModel prevents badge collisions on tight social 18.4m span and expands engineering1 on focus', () => {
  const base = buildSampleDentalToBearRoute();
  const mapSegments = buildRouteSegments(base.nodes, base.edges);
  const route = { ...base, mapSegments };

  const projectOverview = (node) => {
    const p = svgPosition(node);
    return { x: p.x * 0.65, y: p.y * 0.65 };
  };

  const overview = buildRouteVisualModel({
    route,
    startId: 'dentalJc',
    endId: 'bearStatue',
    isZoomedIn: false,
    showEntrances: false,
    projectToScreen: projectOverview,
  });

  // No two rendered badges may overlap at overview
  for (let i = 0; i < overview.badges.length; i += 1) {
    for (let j = i + 1; j < overview.badges.length; j += 1) {
      assert.equal(
        boxesOverlap(overview.badges[i].box, overview.badges[j].box),
        false,
        `Overview badges overlap: ${overview.badges[i].id} vs ${overview.badges[j].id}`,
      );
    }
  }

  // Detail junction label is decluttered at overview
  const overviewJunction = overview.junctions.find((j) => j.id === 'hyeDangEngineering3Jc');
  assert.equal(overviewJunction.hasDeclutteredLabel, false);

  // Zoomed-in / portal focus on engineering1 at 1.75x scale
  const projectFocused = (node) => {
    const p = svgPosition(node);
    return { x: p.x * 1.18, y: p.y * 1.18 };
  };
  const eng1Portal = base.portals.find((p) => p.buildingId === 'engineering1');
  const focused = buildRouteVisualModel({
    route,
    startId: 'dentalJc',
    endId: 'bearStatue',
    activeItem: { ...eng1Portal, kind: 'portal' },
    isZoomedIn: true,
    showEntrances: false,
    hoveredNodeId: 'hyeDangEngineering3Jc',
    projectToScreen: projectFocused,
  });

  // Social (18.4m) stays combined, never splits into colliding entry/exit badges
  const socialBadges = focused.badges.filter((b) => b.portalKey === 'social-1');
  assert.ok(socialBadges.length <= 1);

  // Engineering1 expands into entry + exit + gradient floor-change badge with building guidance
  const eng1Entry = focused.badges.find((b) => b.id === 'portal-entry-engineering1-1');
  const eng1Exit = focused.badges.find((b) => b.id === 'portal-exit-engineering1-1');
  const eng1Via = focused.badges.find((b) => b.id === 'portal-via-engineering1-1');
  assert.ok(eng1Entry && eng1Exit && eng1Via);
  assert.equal(eng1Via.kind, 'floor-change');
  assert.equal(eng1Via.label, '제1공학관 1F→4F');
  assert.equal(eng1Via.subLabel, '엘리베이터 이용');

  // No overlap in focused mode either
  for (let i = 0; i < focused.badges.length; i += 1) {
    for (let j = i + 1; j < focused.badges.length; j += 1) {
      assert.equal(
        boxesOverlap(focused.badges[i].box, focused.badges[j].box),
        false,
        `Focused badges overlap: ${focused.badges[i].id} vs ${focused.badges[j].id}`,
      );
    }
  }

  // Hovering exposes detail junction label
  const hoveredJunction = focused.junctions.find((j) => j.id === 'hyeDangEngineering3Jc');
  assert.equal(hoveredJunction.showHoverLabel, true);
});

test('compact building badges identify the travel method regardless of facility coordinates', () => {
  for (const [via, subtitle] of [['elevator', '엘리베이터 이용'], ['stair', '계단 이용']]) {
    for (const mapped of [false, true]) {
      const { nodes, edges } = buildSampleDentalToBearRoute();
      const facility = nodes.find(n => n.id === 'engineering1Elevator');
      facility.kind = via;
      if (mapped) Object.assign(facility, c(37.321, 127.126));
      for (const edge of edges) {
        if ([edge.from, edge.to].includes(facility.id)) edge.condition = via;
      }
      const portals = buildPortals(nodes, edges);
      const portal = portals.find(p => p.buildingId === 'engineering1');
      const model = buildRouteVisualModel({
        route: { nodes, edges, portals, mapSegments: buildRouteSegments(nodes, edges) },
        startId: 'dentalJc',
        endId: 'bearStatue',
        activeItem: { ...portal, kind: 'portal' },
        isZoomedIn: false,
        projectToScreen: node => {
          const p = svgPosition(node);
          return { x: p.x * 0.5, y: p.y * 0.5 };
        },
      });
      const badge = model.badges.find(b => b.id === `portal-combined-${portal.key}`);
      assert.equal(badge.label, '제1공학관 1F→4F');
      assert.equal(badge.subLabel, subtitle);
    }
  }
});

test('unmapped portal produces building notice without inventing coordinates', () => {
  const nodes = [
    { id: 'h1', name: '제1공학관 1층 복도', buildingId: 'engineering1', floor: 1, kind: 'hall' },
    { id: 'el', name: '제1공학관 엘리베이터', buildingId: 'engineering1', floor: null, kind: 'elevator' },
    { id: 'h4', name: '제1공학관 4층 복도', buildingId: 'engineering1', floor: 4, kind: 'hall' },
  ];
  const edges = [
    { id: 'e1', from: 'h1', to: 'el', kind: 'indoorPath', condition: 'elevator' },
    { id: 'e2', from: 'el', to: 'h4', kind: 'indoorPath', condition: 'elevator' },
  ];
  const portals = buildPortals(nodes, edges);
  const mapSegments = buildRouteSegments(nodes, edges);
  assert.deepEqual(mapSegments, []);

  const model = buildRouteVisualModel({
    route: { nodes, edges, portals, mapSegments },
    startId: 'h1',
    endId: 'h4',
    projectToScreen: () => ({ x: 0, y: 0 }),
  });

  assert.equal(model.badges.length, 0);
  assert.equal(model.unmappedPortals.length, 1);
  assert.equal(model.unmappedPortals[0].buildingId, 'engineering1');
  assert.equal(model.unmappedPortals[0].via, 'elevator');
});

test('showEntrances is a strict master switch for non-endpoint, non-active badges', () => {
  const base = buildSampleDentalToBearRoute();
  const mapSegments = buildRouteSegments(base.nodes, base.edges);
  const route = { ...base, mapSegments };
  const scaled = (k) => (node) => {
    const p = svgPosition(node);
    return { x: p.x * k, y: p.y * k };
  };
  const projectOverview = scaled(0.72);
  const projectZoomed = scaled(1.18);
  const common = { route, startId: 'dentalJc', endId: 'bearStatue' };
  const assertNoOverlap = (badges, label) => {
    for (let i = 0; i < badges.length; i += 1) {
      for (let j = i + 1; j < badges.length; j += 1) {
        assert.equal(
          boxesOverlap(badges[i].box, badges[j].box),
          false,
          `${label} badges overlap: ${badges[i].id} vs ${badges[j].id}`,
        );
      }
    }
  };
  const nonEndpoint = (m) => m.badges.filter((b) => b.kind !== 'endpoint');

  // 1. ON at overview
  const onOverview = buildRouteVisualModel({
    ...common,
    isZoomedIn: false,
    showEntrances: true,
    projectToScreen: projectOverview,
  });
  assert.ok(onOverview.badges.some((b) => b.id.startsWith('portal-combined-')));
  assert.ok(onOverview.badges.some((b) => b.id === 'junction-label-hyeDangEngineering3Jc'));
  assertNoOverlap(onOverview.badges, 'ON overview');

  // 2. ON at zoomed
  const onZoomed = buildRouteVisualModel({
    ...common,
    isZoomedIn: true,
    showEntrances: true,
    projectToScreen: projectZoomed,
  });
  assert.ok(nonEndpoint(onZoomed).length > 0);
  assert.ok(onZoomed.badges.some((b) => b.id.startsWith('portal-')));
  assertNoOverlap(onZoomed.badges, 'ON zoomed');

  // 3 & 4. OFF at overview and zoomed: only endpoint badges, junction dots stay
  for (const [isZoomedIn, projectToScreen] of [
    [false, projectOverview],
    [true, projectZoomed],
  ]) {
    const off = buildRouteVisualModel({
      ...common,
      isZoomedIn,
      showEntrances: false,
      projectToScreen,
    });
    assert.ok(off.badges.length > 0);
    assert.deepEqual(
      nonEndpoint(off).map((b) => b.id),
      [],
      `OFF (isZoomedIn=${isZoomedIn}) must only keep endpoint badges`,
    );
    assert.ok(off.badges.every((b) => b.kind === 'endpoint'));
    assert.equal(off.badges.some((b) => b.kind === 'junction'), false);
    assert.ok(off.junctions.length > 0);
    assert.ok(off.junctions.some((j) => j.id === 'hyeDangEngineering3Jc'));
  }

  // 5. OFF + active engineering1 portal + hovered junction
  const eng1Portal = base.portals.find((p) => p.buildingId === 'engineering1');
  const active = buildRouteVisualModel({
    ...common,
    activeItem: { ...eng1Portal, kind: 'portal' },
    isZoomedIn: true,
    showEntrances: false,
    hoveredNodeId: 'hyeDangEngineering3Jc',
    projectToScreen: projectZoomed,
  });
  assert.equal(active.badges.filter((b) => b.kind === 'endpoint').length, 2);
  assert.ok(active.badges.some((b) => b.id === 'portal-entry-engineering1-1'));
  assert.ok(active.badges.some((b) => b.id === 'portal-exit-engineering1-1'));
  assert.ok(active.badges.some((b) => b.id === 'portal-via-engineering1-1'));
  assert.equal(active.badges.filter((b) => b.portalKey === 'social-1').length, 0);
  assert.equal(active.badges.some((b) => b.kind === 'junction'), false);
  assert.equal(
    active.junctions.find((j) => j.id === 'hyeDangEngineering3Jc').showHoverLabel,
    true,
  );
  assertNoOverlap(active.badges, 'active');

  // 6. Endpoint floor-change badge (portal starting at startId / endId)
  const endpointNodes = [
    { id: 'epH1', name: 'Eng1 1F hall', buildingId: 'engineering1', floor: 1, kind: 'hall', ...c(37.3210, 127.1259) },
    { id: 'epEl', name: 'Eng1 elevator', buildingId: 'engineering1', floor: null, kind: 'elevator' },
    { id: 'epH4', name: 'Eng1 4F hall', buildingId: 'engineering1', floor: 4, kind: 'hall', ...c(37.3205, 127.1262) },
    { id: 'epOut', name: 'Outdoor junction', buildingId: null, floor: null, kind: 'outdoorPath', ...c(37.3200, 127.1270) },
  ];
  const endpointEdges = [
    { id: 'p1', from: 'epH1', to: 'epEl', kind: 'indoorPath', condition: 'elevator' },
    { id: 'p2', from: 'epEl', to: 'epH4', kind: 'indoorPath', condition: 'elevator' },
    { id: 'p3', from: 'epH4', to: 'epOut', kind: 'indoorPath', condition: 'flat' },
  ];
  const epPortals = buildPortals(endpointNodes, endpointEdges);
  const epRoute = {
    nodes: endpointNodes,
    edges: endpointEdges,
    portals: epPortals,
    mapSegments: buildRouteSegments(endpointNodes, endpointEdges),
  };
  const epCommon = {
    route: epRoute,
    startId: 'epH1',
    endId: 'epOut',
    isZoomedIn: false,
    projectToScreen: projectOverview,
  };
  const isViaEndpoint = (b) => b.id.startsWith('portal-via-endpoint-');
  const epOff = buildRouteVisualModel({ ...epCommon, showEntrances: false });
  assert.equal(epOff.badges.some(isViaEndpoint), false);
  assert.ok(epOff.badges.some((b) => b.kind === 'endpoint'));
  const epOn = buildRouteVisualModel({ ...epCommon, showEntrances: true });
  const epViaOn = epOn.badges.find(isViaEndpoint);
  assert.ok(epViaOn, 'showEntrances: true should reveal endpoint floor-change badge');
  assert.equal(epViaOn.label, '제1공학관 1F→4F');
  assert.equal(epViaOn.subLabel, '엘리베이터 이용');
  const epActive = buildRouteVisualModel({
    ...epCommon,
    showEntrances: false,
    activeItem: { ...epPortals.find((p) => p.key === epViaOn.portalKey), kind: 'portal' },
  });
  assert.ok(epActive.badges.some(isViaEndpoint));
  assert.ok(epActive.badges.some((b) => b.kind === 'endpoint'));
});
