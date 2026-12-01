import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { remoteRequest, runRemoteObservation } from './team-server/page-speed-remote.mjs';

const revision = 'b2419bf931d88db4fbc23a7e8f0d902ea1659001';

test('an unaudited deployment or missing test account is skipped without network access', async () => {
  const request = () => assert.fail('skipped observations must never send a request');
  assert.equal((await runRemoteObservation({ BENCH_DEPLOYED_REVISION: 'unknown' }, request)).status, 'skipped');
  const skipped = await runRemoteObservation({ BENCH_DEPLOYED_REVISION: revision }, request);
  assert.equal(skipped.status, 'skipped');
  assert.match(skipped.reason, /凭据/);
});

test('prohibited paths, queries, writes and redirect destinations never reach the server', async () => {
  const hits = [];
  const server = createServer((request, response) => {
    hits.push(request.method + ' ' + request.url);
    const crossOrigin = 'http://localhost:' + server.address().port + '/api/team/auth/session';
    response.writeHead(302, { Location: crossOrigin }).end();
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const request = remoteRequest(origin);
  try {
    for (const pathname of ['/api/projects', '/api/team/auth/session?other=1', '/api/team/auth/session?',
      '/api/team/auth/foo/../session', '/api/team/auth/%73ession', '/api/team/auth/session#fragment',
      '//localhost:' + server.address().port + '/api/team/auth/session']) {
      await assert.rejects(request(pathname), /护栏/);
    }
    await assert.rejects(request('/api/team/auth/session', { method: 'POST' }), /护栏/);
    assert.deepEqual(hits, []);
    await assert.rejects(request('/api/team/health/live', { redirect: 'follow' }), /重定向/);
    assert.deepEqual(hits, ['GET /api/team/health/live']);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('official observations keep only metrics and label all skipped browser paths', async () => {
  const paths = [];
  const fakeCsrf = ['fixture', 'csrf'].join('-');
  const fakePassword = ['fixture', 'password'].join('-');
  const env = {
    BENCH_DEPLOYED_REVISION: revision,
    BENCH_ORIGIN: 'https://example.invalid',
    BENCH_ADMIN_EMPLOYEE_ID: 'fixture-admin',
    BENCH_ADMIN_PASSWORD: fakePassword,
  };
  const fetch = async (url, init) => {
    paths.push(init.method + ' ' + new URL(url).pathname);
    assert.equal(init.redirect, 'manual');
    switch (new URL(url).pathname) {
      case '/api/team/auth/csrf':
        return Response.json({ csrfToken: fakeCsrf }, { headers: { 'set-cookie': '__Host-team_csrf=' + fakeCsrf + '; Secure' } });
      case '/api/team/auth/login':
        assert.equal(JSON.parse(init.body).password, env.BENCH_ADMIN_PASSWORD);
        assert.equal(new Headers(init.headers).get('x-csrf-token'), fakeCsrf);
        return Response.json({ user: { role: 'admin' }, mustChangePassword: false },
          { headers: { 'set-cookie': '__Host-team_session=fixture-session; Secure' } });
      case '/api/team/console/overview':
        assert.match(new Headers(init.headers).get('cookie'), /fixture-session/);
        return Response.json({ counts: { running: 2, queued: 1 }, privateField: 'fixture-result' });
      default:
        assert.fail('unexpected outgoing request');
    }
  };
  const report = await runRemoteObservation(env, fetch);
  assert.equal(report.status, 'complete');
  assert.equal(report.observations['admin-overview-api'].count, 20);
  assert.equal(report.observations['admin-overview'].status, 'skipped');
  assert.equal(report.observations['project-detail'].status, 'skipped');
  assert.equal(paths.filter(path => path.startsWith('POST ')).length, 1);
  assert.doesNotMatch(JSON.stringify(report), /example\.invalid|fixture-/);
});
