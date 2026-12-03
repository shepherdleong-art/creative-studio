import assert from 'node:assert/strict';
import http from 'node:http';
import { warmTeamHttpRoutes, resetTeamHttpWarmupForTests } from '../lib/team-service/http-warmup.ts';

const seen: string[] = [];
const server = http.createServer((request, response) => {
  seen.push(request.url ?? '');
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end('<!doctype html><title>warm</title>');
});
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
assert.ok(address && typeof address === 'object');
const origin = `http://127.0.0.1:${address.port}`;

try {
  resetTeamHttpWarmupForTests();
  const [first, second] = await Promise.all([
    warmTeamHttpRoutes({ origin, timeoutMs: 2_000 }),
    warmTeamHttpRoutes({ origin, timeoutMs: 2_000 }),
  ]);
  assert.deepEqual([first, second], [true, true]);
  assert.deepEqual(seen, ['/team/login'], 'readiness warmup must issue one deduplicated route request');

  resetTeamHttpWarmupForTests();
  assert.equal(await warmTeamHttpRoutes({ origin: 'http://127.0.0.1:1', timeoutMs: 100 }), false);
  assert.equal(await warmTeamHttpRoutes({ origin, timeoutMs: 2_000 }), true,
    'a failed warmup must be retryable by the next readiness attempt');
  assert.deepEqual(seen, ['/team/login', '/team/login']);
} finally {
  resetTeamHttpWarmupForTests();
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

console.log('team health warmup passed');
