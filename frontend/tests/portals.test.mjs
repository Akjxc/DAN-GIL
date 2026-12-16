import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPortals, formatFloor } from '../src/portals.js';

const coords = (latitude, longitude) => ({ latitude, longitude });

test('1F -> 4F elevator transition infers floors from adjacent hall nodes and prefers entrance coords', () => {
  const nodes = [
    { id: 'dentalJc', name: '치과대학 분기점', buildingId: null, floor: null, kind: 'outdoorPath', ...coords(37.321, 127.126) },
    { id: 'engineering1EntranceF1', name: '제1공학관 1층 출입구', buildingId: 'engineering1', floor: 1, kind: 'entrance', ...coords(37.3215, 127.1271) },
    { id: 'engineering1F1Hall', name: '제1공학관 1층 복도', buildingId: 'engineering1', floor: 1, kind: 'hall', ...coords(37.3216, 127.1272) },
    { id: 'engineering1Elevator', name: '제1공학관 엘리베이터', buildingId: 'engineering1', floor: null, kind: 'elevator' },
    { id: 'engineering1F4Hall', name: '제1공학관 4층 복도', buildingId: 'engineering1', floor: 4, kind: 'hall' },
    { id: 'engineering1EntranceF4', name: '제1공학관 4층 출입구', buildingId: 'engineering1', floor: 4, kind: 'entrance', ...coords(37.3218, 127.1275) },
    { id: 'bearStatue', name: '곰상(평화의광장)', buildingId: null, floor: null, kind: 'outdoorPath', ...coords(37.322, 127.128) },
  ];
  const edges = [
    { id: 'dentalToEng1', from: 'dentalJc', to: 'engineering1EntranceF1', kind: 'outdoorPath', condition: 'slope' },
    { id: 'eng1F1HallToEntrance', from: 'engineering1EntranceF1', to: 'engineering1F1Hall', kind: 'indoorPath', condition: 'flat' },
    { id: 'eng1F1ToEl', from: 'engineering1F1Hall', to: 'engineering1Elevator', kind: 'indoorPath', condition: 'elevator' },
    { id: 'eng1F4ToEl', from: 'engineering1Elevator', to: 'engineering1F4Hall', kind: 'indoorPath', condition: 'elevator' },
    { id: 'eng1F4HallToEntrance', from: 'engineering1F4Hall', to: 'engineering1EntranceF4', kind: 'indoorPath', condition: 'flat' },
    { id: 'eng1ToBear', from: 'engineering1EntranceF4', to: 'bearStatue', kind: 'outdoorPath', condition: 'flat' },
  ];

  const portals = buildPortals(nodes, edges);
  assert.equal(portals.length, 1);
  assert.deepEqual(portals[0], {
    key: 'engineering1-1',
    buildingId: 'engineering1',
    buildingName: '제1공학관',
    entryFloor: 1,
    exitFloor: 4,
    via: 'elevator',
    anchor: {
      nodeId: 'engineering1EntranceF1',
      name: '제1공학관 1층 출입구',
      kind: 'entrance',
      floor: 1,
      latitude: 37.3215,
      longitude: 127.1271,
    },
    edgeIds: [
      'eng1F1HallToEntrance',
      'eng1F1ToEl',
      'eng1F4ToEl',
      'eng1F4HallToEntrance',
    ],
  });
});

test('reverse direction 4F -> 1F preserves traversal entry/exit floors and entry anchor', () => {
  const nodes = [
    { id: 'engineering1EntranceF4', name: '제1공학관 4층 출입구', buildingId: 'engineering1', floor: 4, kind: 'entrance', ...coords(37.3218, 127.1275) },
    { id: 'engineering1F4Hall', name: '제1공학관 4층 복도', buildingId: 'engineering1', floor: 4, kind: 'hall' },
    { id: 'engineering1Elevator', name: '제1공학관 엘리베이터', buildingId: 'engineering1', floor: null, kind: 'elevator' },
    { id: 'engineering1F1Hall', name: '제1공학관 1층 복도', buildingId: 'engineering1', floor: 1, kind: 'hall' },
    { id: 'engineering1EntranceF1', name: '제1공학관 1층 출입구', buildingId: 'engineering1', floor: 1, kind: 'entrance', ...coords(37.3215, 127.1271) },
  ];
  const edges = [
    { id: 'e1', from: 'engineering1EntranceF4', to: 'engineering1F4Hall', kind: 'indoorPath', condition: 'flat' },
    { id: 'e2', from: 'engineering1F4Hall', to: 'engineering1Elevator', kind: 'indoorPath', condition: 'elevator' },
    { id: 'e3', from: 'engineering1Elevator', to: 'engineering1F1Hall', kind: 'indoorPath', condition: 'elevator' },
    { id: 'e4', from: 'engineering1F1Hall', to: 'engineering1EntranceF1', kind: 'indoorPath', condition: 'flat' },
  ];

  const portals = buildPortals(nodes, edges);
  assert.equal(portals.length, 1);
  assert.equal(portals[0].entryFloor, 4);
  assert.equal(portals[0].exitFloor, 1);
  assert.equal(portals[0].via, 'elevator');
  assert.equal(portals[0].anchor.nodeId, 'engineering1EntranceF4');
  assert.deepEqual(portals[0].edgeIds, ['e1', 'e2', 'e3', 'e4']);
});

test('supports B1 negative floor (-1) and chat snake_case building_id', () => {
  const nodes = [
    { id: 'softwareEntranceB1', name: '소프트웨어ICT관/미디어센터 지하 1층 출입구', buildingId: 'softwareMedia', building_id: 'softwareMedia', floor: -1, kind: 'entrance', ...coords(37.3228, 127.1267) },
    { id: 'softwareMediaB1Hall', name: '소프트웨어ICT관/미디어센터 지하 1층 복도', building_id: 'softwareMedia', floor: -1, kind: 'hall' },
    { id: 'softwareMediaElevator', name: '소프트웨어ICT관/미디어센터 엘리베이터', building_id: 'softwareMedia', floor: null, kind: 'elevator' },
    { id: 'softwareMediaF3Hall', name: '소프트웨어ICT관/미디어센터 3층 복도', building_id: 'softwareMedia', floor: 3, kind: 'hall' },
    { id: 'softwareEntranceF3', name: '소프트웨어ICT관/미디어센터 3층 출입구', buildingId: 'softwareMedia', building_id: 'softwareMedia', floor: 3, kind: 'entrance', ...coords(37.3224, 127.1265) },
  ];
  const edges = [
    { id: 'sw1', from: 'softwareEntranceB1', to: 'softwareMediaB1Hall', kind: 'indoorPath', condition: 'flat' },
    { id: 'sw2', from: 'softwareMediaB1Hall', to: 'softwareMediaElevator', kind: 'indoorPath', condition: 'elevator' },
    { id: 'sw3', from: 'softwareMediaElevator', to: 'softwareMediaF3Hall', kind: 'indoorPath', condition: 'elevator' },
    { id: 'sw4', from: 'softwareMediaF3Hall', to: 'softwareEntranceF3', kind: 'indoorPath', condition: 'flat' },
  ];

  const portals = buildPortals(nodes, edges);
  assert.equal(portals.length, 1);
  assert.equal(portals[0].buildingId, 'softwareMedia');
  assert.equal(portals[0].entryFloor, -1);
  assert.equal(portals[0].exitFloor, 3);
  assert.equal(formatFloor(portals[0].entryFloor), 'B1');
  assert.equal(formatFloor(portals[0].exitFloor), '3F');
  assert.equal(portals[0].via, 'elevator');
});

test('repeat visits to the same building create separate portals with unique keys', () => {
  const nodes = [
    { id: 'eng1E1', name: '제1공학관 1층 출입구', buildingId: 'engineering1', floor: 1, kind: 'entrance', ...coords(37.3215, 127.1271) },
    { id: 'eng1H1', name: '제1공학관 1층 복도', buildingId: 'engineering1', floor: 1, kind: 'hall' },
    { id: 'eng1E2', name: '제1공학관 2층 출입구', buildingId: 'engineering1', floor: 2, kind: 'entrance', ...coords(37.3216, 127.1272) },
    { id: 'socialE2', name: '사회과학관 2층 출입구', buildingId: 'social', floor: 2, kind: 'entrance', ...coords(37.3212, 127.1269) },
    { id: 'eng1ReE1', name: '제1공학관 1층 출입구', buildingId: 'engineering1', floor: 1, kind: 'entrance', ...coords(37.3215, 127.1271) },
    { id: 'eng1ReStair', name: '제1공학관 1층 계단', buildingId: 'engineering1', floor: 1, kind: 'stair' },
    { id: 'eng1ReH3', name: '제1공학관 3층 복도', buildingId: 'engineering1', floor: 3, kind: 'hall' },
  ];
  const edges = [
    { id: 'a1', from: 'eng1E1', to: 'eng1H1', kind: 'indoorPath', condition: 'flat' },
    { id: 'a2', from: 'eng1H1', to: 'eng1E2', kind: 'indoorPath', condition: 'stair' },
    { id: 'out1', from: 'eng1E2', to: 'socialE2', kind: 'outdoorPath', condition: 'flat' },
    { id: 'out2', from: 'socialE2', to: 'eng1ReE1', kind: 'outdoorPath', condition: 'flat' },
    { id: 'b1', from: 'eng1ReE1', to: 'eng1ReStair', kind: 'indoorPath', condition: 'stair' },
    { id: 'b2', from: 'eng1ReStair', to: 'eng1ReH3', kind: 'indoorPath', condition: 'flat' },
  ];

  const portals = buildPortals(nodes, edges);
  assert.equal(portals.length, 3);
  assert.deepEqual(
    portals.map((p) => [p.key, p.buildingId, p.entryFloor, p.exitFloor, p.via]),
    [
      ['engineering1-1', 'engineering1', 1, 2, 'stair'],
      ['social-1', 'social', 2, 2, null],
      ['engineering1-2', 'engineering1', 1, 3, 'stair'],
    ],
  );
  assert.deepEqual(portals[0].edgeIds, ['a1', 'a2']);
  assert.deepEqual(portals[1].edgeIds, []);
  assert.deepEqual(portals[2].edgeIds, ['b1', 'b2']);
});

test('start equals end handles outdoor-only and single building entrance routes', () => {
  const outdoorOnly = buildPortals(
    [{ id: 'dentalJc', name: '치과대학 분기점', buildingId: null, floor: null, kind: 'outdoorPath', ...coords(37.321, 127.126) }],
    [],
  );
  assert.deepEqual(outdoorOnly, []);

  const buildingOnly = buildPortals(
    [{ id: 'engineering1EntranceF1', name: '제1공학관 1층 출입구', buildingId: 'engineering1', floor: 1, kind: 'entrance', ...coords(37.3215, 127.1271) }],
    [],
  );
  assert.equal(buildingOnly.length, 1);
  assert.equal(buildingOnly[0].key, 'engineering1-1');
  assert.equal(buildingOnly[0].entryFloor, 1);
  assert.equal(buildingOnly[0].exitFloor, 1);
  assert.equal(buildingOnly[0].via, null);
  assert.deepEqual(buildingOnly[0].edgeIds, []);
  assert.equal(buildingOnly[0].anchor.nodeId, 'engineering1EntranceF1');
});

test('missing coordinates return null anchor and entrance coordinates take priority over hall coordinates', () => {
  const noCoords = buildPortals(
    [
      { id: 'h1', name: '제1공학관 1층 복도', building_id: 'engineering1', floor: 1, kind: 'hall' },
      { id: 'el', name: '제1공학관 엘리베이터', building_id: 'engineering1', floor: null, kind: 'elevator' },
      { id: 'h4', name: '제1공학관 4층 복도', building_id: 'engineering1', floor: 4, kind: 'hall', latitude: null, longitude: null },
    ],
    [
      { id: 'e1', from: 'h1', to: 'el', kind: 'indoorPath', condition: 'elevator' },
      { id: 'e2', from: 'el', to: 'h4', kind: 'indoorPath', condition: 'elevator' },
    ],
  );
  assert.equal(noCoords.length, 1);
  assert.equal(noCoords[0].anchor, null);
  assert.equal(noCoords[0].entryFloor, 1);
  assert.equal(noCoords[0].exitFloor, 4);

  const entrancePriority = buildPortals(
    [
      { id: 'h1', name: '제1공학관 1층 복도', building_id: 'engineering1', floor: 1, kind: 'hall', ...coords(37.321, 127.126) },
      { id: 'ent1', name: '제1공학관 1층 출입구', building_id: 'engineering1', floor: 1, kind: 'entrance', ...coords(37.3215, 127.1271) },
    ],
    [{ id: 'e1', from: 'h1', to: 'ent1', kind: 'indoorPath', condition: 'flat' }],
  );
  assert.equal(entrancePriority[0].anchor.nodeId, 'ent1');
});
