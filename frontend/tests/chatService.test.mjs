import test from 'node:test';
import assert from 'node:assert/strict';

import { sendChatMessage } from '../src/services/chatService.js';

test('sendChatMessage forwards routeEdgeIds as normalized route_edge_ids alongside departure_at and excluded_edge_ids', async () => {
  const originalFetch = globalThis.fetch;
  const captured = [];

  try {
    globalThis.fetch = async (url, options) => {
      captured.push({ url, options, body: JSON.parse(options.body) });
      return new Response(JSON.stringify({ status: 'reply', message: '확인했습니다.' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    await sendChatMessage('1공 엘리베이터 고장났어', [], {
      departureAt: '2026-12-17T10:00:00+09:00',
      excludedEdgeIds: ['edgeA', 'edgeA', ' edgeB '],
      routeEdgeIds: ['e1', ' e2 ', 'e1', '', null],
    });

    assert.equal(captured.length, 1);
    assert.equal(captured[0].url, '/api/chat');
    assert.equal(captured[0].body.departure_at, '2026-12-17T10:00:00+09:00');
    assert.deepEqual(captured[0].body.excluded_edge_ids, ['edgeA', 'edgeB']);
    assert.deepEqual(captured[0].body.route_edge_ids, ['e1', 'e2']);

    // Omitting routeEdgeIds sends an empty array
    await sendChatMessage('도서관 가는 길 알려줘', []);
    assert.equal(captured.length, 2);
    assert.deepEqual(captured[1].body.excluded_edge_ids, []);
    assert.deepEqual(captured[1].body.route_edge_ids, []);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('sendChatMessage rethrows AbortError when cancelled', async () => {
  const originalFetch = globalThis.fetch;
  try {
    const abortErr = new DOMException('Aborted', 'AbortError');
    globalThis.fetch = async () => {
      throw abortErr;
    };
    await assert.rejects(
      () => sendChatMessage('1공 엘리베이터 고장났어', []),
      (err) => err?.name === 'AbortError',
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('sendChatMessage includes current_location_node_id only when non-empty and never sends raw coordinates', async () => {
  const originalFetch = globalThis.fetch;
  const captured = [];

  try {
    globalThis.fetch = async (url, options) => {
      captured.push({ url, options, body: JSON.parse(options.body) });
      return new Response(JSON.stringify({ status: 'reply', message: '확인했습니다.' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    await sendChatMessage('여기서 곰상까지 계단 없이', [], {
      currentLocationNodeId: '  mainGateJc  ',
    });
    assert.equal(captured.length, 1);
    assert.equal(captured[0].body.current_location_node_id, 'mainGateJc');
    assert.equal(Object.hasOwn(captured[0].body, 'latitude'), false);
    assert.equal(Object.hasOwn(captured[0].body, 'longitude'), false);

    await sendChatMessage('곰상까지 계단 없이', []);
    assert.equal(captured.length, 2);
    assert.equal(Object.hasOwn(captured[1].body, 'current_location_node_id'), false);
    assert.equal(Object.hasOwn(captured[1].body, 'latitude'), false);
    assert.equal(Object.hasOwn(captured[1].body, 'longitude'), false);

    await sendChatMessage('정문에서 곰상까지', [], {
      currentLocationNodeId: '   ',
    });
    assert.equal(captured.length, 3);
    assert.equal(Object.hasOwn(captured[2].body, 'current_location_node_id'), false);
    assert.equal(Object.hasOwn(captured[2].body, 'latitude'), false);
    assert.equal(Object.hasOwn(captured[2].body, 'longitude'), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
