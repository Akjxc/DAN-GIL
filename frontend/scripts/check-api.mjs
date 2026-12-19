// From the repository root: node frontend/scripts/check-api.mjs
// Use a fresh in-memory backend only. Never submit the test report to a deployment.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { requestPlaces, requestRoute, requestRouteAlternatives } from '../src/services/routeService.js';
import { fetchActiveBlocks, submitReport } from '../src/services/reportService.js';
import { sendChatMessage } from '../src/services/chatService.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const python = process.platform === 'win32' ? '.venv/Scripts/python.exe' : '.venv/bin/python';
const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (/^(DANGIL_|GEMINI_|VERCEL|UPSTASH_)/i.test(key)) delete env[key];
}
const backend = spawn(python, ['-c', `
import socket, uvicorn
with socket.socket() as sock:
    sock.bind(("127.0.0.1", 0))
    sock.listen()
    print(sock.getsockname()[1], flush=True)
    server = uvicorn.Server(uvicorn.Config("backend.main:app", log_level="warning"))
    server.run(sockets=[sock])
`], { cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
const originalFetch = globalThis.fetch;
let vite;
try {
  const lines = createInterface({ input: backend.stdout });
  const [port] = await Promise.race([
    once(lines, 'line'),
    once(backend, 'exit').then(() => { throw Error('Backend exited before binding'); }),
  ]);
  assert.match(port, /^\d+$/);
  const target = 'http://127.0.0.1:' + port;
  vite = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    configFile: false, envFile: false, logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, proxy: { '/api': target }, hmr: false },
  });
  await vite.listen();
  const origin = 'http://127.0.0.1:' + vite.httpServer.address().port;
  globalThis.fetch = async (path, options) => {
    assert.match(path, /^\/api\//);
    const response = await originalFetch(origin + path, {
      ...options, redirect: 'error', signal: options?.signal ?? AbortSignal.timeout(15000),
    });
    assert.match(response.headers.get('content-type') ?? '', /^application\/json/);
    return response;
  };
  assert.deepEqual(await (await fetch('/api/health')).json(), { status: 'ok' });
  const places = await requestPlaces();
  const start = 'dentalJc', end = 'bearStatue';
  for (const id of [start, end]) assert.ok(places.some(p => p.id === id));
  const departureAt = '2026-12-18T10:00:00+09:00';
  const route = (excludedEdgeIds = []) =>
    requestRoute(start, end, true, undefined, 'accessible', { excludedEdgeIds, departureAt });
  const edge = 'engineering1F4HallToEntrance';
  const ids = result => result.edges.map(e => e.id);
  const baseline = await route();
  assert.ok(ids(baseline).includes(edge));
  const detour = await route([edge]);
  assert.equal(detour.status, 'ok');
  assert.ok(!ids(detour).includes(edge));
  assert.ok(detour.bypassed_reasons.some(r => r.target_id === edge));
  assert.deepEqual(await fetchActiveBlocks(), []);
  assert.deepEqual(ids(await route()), ids(baseline));
  const campus = JSON.parse(readFileSync(new URL('../../data/campus.json', import.meta.url), 'utf8'));
  const exits = campus.edges.filter(e => [e.from, e.to].includes(start)).map(e => e.id);
  assert.equal((await route(exits)).status, 'no_route');
  // A strict search must never silently select a stair route, even after comparison.
  const strict = await requestRoute('bearStatue', 'libraryEntranceF3', true, undefined,
    'accessible', { excludedEdgeIds: [edge], departureAt });
  assert.equal(strict.status, 'no_route');
  assert.ok(!strict.alternatives?.length);
  const retry = strict.alternative_request;
  assert.equal(retry.allow_exceptions, false);
  assert.deepEqual(retry.excluded_edge_ids, [edge]);
  assert.equal(Date.parse(retry.departure_at), Date.parse(departureAt));
  const comparison = await requestRouteAlternatives(retry);
  assert.equal(comparison.status, 'no_route');
  assert.deepEqual(comparison.edges, []);
  assert.deepEqual(comparison.nodes, []);
  const [candidate] = comparison.alternatives;
  assert.equal(candidate.includes_stairs, true);
  assert.equal(candidate.route.status, 'ok');
  assert.ok(candidate.route.metrics.stair_sections > 0);
  assert.ok(!ids(candidate.route).includes(edge));
  await assert.rejects(sendChatMessage('경로 알려줘', [], {
    routeEdgeIds: ids(detour), excludedEdgeIds: [edge], departureAt,
  }), /GEMINI_API_KEY/);
  const target_id = 'engineering1Elevator';
  assert.ok(baseline.nodes.some(n => n.id === target_id));
  const report = await submitReport({ target_type: 'node', target_id, reason: '고장' });
  assert.deepEqual((await fetchActiveBlocks()).map(b => b.id), [report.id]);
  const shared = await route();
  assert.equal(shared.status, 'ok');
  assert.equal(shared.metrics.stair_sections, 0);
  assert.ok(!shared.nodes.some(n => n.id === target_id));
  assert.ok(shared.nodes.some(n => n.id.startsWith('softwareMedia')));
  console.log('PASS: health, places, private detour/reset, no_route, explicit comparison, unavailable chat, shared report and stair-free detour');
} finally {
  globalThis.fetch = originalFetch;
  backend.kill();
  await vite?.close();
}
