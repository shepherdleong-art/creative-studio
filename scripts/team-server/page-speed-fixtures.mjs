import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import Database from 'better-sqlite3';
import sharp from 'sharp';
import { createUiAcceptanceApi } from './ui-acceptance-fixtures.mjs';

export const fixtureSeed = 0x20261201;
const exec = promisify(execFile);
const stamp = '2026-11-20T00:00:00.000Z';

async function availablePort() {
  const probe = net.createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  return port;
}

async function stopServer(server, signal = 'SIGTERM') {
  if (!server.pid || server.exitCode !== null || server.signalCode !== null) return;
  const exited = new Promise(resolve => server.once('exit', resolve));
  if (process.platform === 'win32') {
    const stopped = spawnSync('taskkill.exe', ['/pid', String(server.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
    if (stopped.status !== 0) server.kill();
  } else {
    server.kill(signal);
  }
  await Promise.race([exited, sleep(5_000, null, { ref: false })]);
  if (server.exitCode === null && server.signalCode === null) {
    server.kill('SIGKILL');
    await exited;
  }
}

export async function withLocalService(action, { configure, restartable = false, monitorEventLoop = false, mode = 'server' } = {}) {
  const standalone = path.resolve(process.env.TEAM_ACCEPTANCE_STANDALONE_DIR ?? '.next/standalone');
  if (!fs.existsSync(path.join(standalone, 'server.js'))) throw new Error('需要现有的生产构建。先运行 npm run build。');
  const buildId = fs.readFileSync(path.join(standalone, '.next', 'BUILD_ID'), 'utf8').trim();
  const port = await availablePort();
  const origin = 'http://127.0.0.1:' + port;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'team-page-speed-'));
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    WINDIR: process.env.WINDIR,
    USERPROFILE: process.env.USERPROFILE,
    TEMP: root,
    TMP: root,
    NODE_ENV: 'production',
    NODE_OPTIONS: '--require=' + JSON.stringify(path.resolve('scripts/team-server/no-external-network.cjs')),
    NEXT_TELEMETRY_DISABLED: '1',
    HOSTNAME: '127.0.0.1',
    PORT: String(port),
    CREATIVE_STUDIO_PORT: String(port),
    CREATIVE_STUDIO_DATA_ROOT: root,
    CREATIVE_STUDIO_DEPLOYMENT_MODE: mode,
    CREATIVE_STUDIO_DEPLOYMENT_ID: 'speed-benchmark-' + randomUUID(),
    CREATIVE_STUDIO_TRUSTED_ORIGIN: origin,
    CREATIVE_STUDIO_TEAM_LOCAL_HTTP: '1',
    CREATIVE_STUDIO_SCRIPT_STUDIO_ENABLE_SCHEDULER: '0',
    CREATIVE_STUDIO_PRODUCTION_IMAGE_PREPROCESS_ENABLED: 'false',
  };
  if (monitorEventLoop) {
    env.NODE_OPTIONS += ' --require=' + JSON.stringify(path.resolve('scripts/team-server/event-loop-probe.cjs'));
  }
  let server;
  async function restart() {
    if (server) await stopServer(server, 'SIGKILL');
    const instanceId = restartable ? randomUUID() : undefined;
    server = spawn(process.execPath, ['server.js'], {
      cwd: standalone, env: instanceId ? { ...env, CREATIVE_STUDIO_INSTANCE_ID: instanceId } : env,
      windowsHide: true, stdio: monitorEventLoop ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'],
    });
    let startupError;
    let log = '';
    server.on('error', error => { startupError = error; });
    for (const stream of [server.stdout, server.stderr]) {
      stream.on('data', chunk => { log = (log + chunk).slice(-4000); });
    }
    const deadline = Date.now() + 90_000;
    for (;;) {
      if (startupError || server.exitCode !== null) throw new Error('隔离服务启动失败 ' + (startupError?.code ?? server.exitCode) + '\n' + log);
      const response = await fetch(origin + (mode === 'server' ? '/api/team/health/ready' : '/'), {
        redirect: 'error', signal: AbortSignal.timeout(3_000),
      }).catch(() => null);
      await response?.body?.cancel();
      if (response?.ok) return instanceId;
      if (Date.now() > deadline) throw new Error('隔离服务 readiness 超时\n' + log);
      await sleep(250);
    }
  }
  async function eventLoop(command) {
    const timeout = AbortSignal.timeout(30_000);
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        timeout.removeEventListener('abort', expired);
        server.off('message', reply);
      };
      const expired = () => { cleanup(); reject(new Error('隔离服务事件循环探针超时')); };
      const reply = message => {
        if (message?.eventLoop !== command) return;
        cleanup();
        resolve(message.result);
      };
      timeout.addEventListener('abort', expired, { once: true });
      server.on('message', reply);
      server.send({ eventLoop: command }, error => {
        if (!error) return;
        cleanup();
        reject(error);
      });
    });
  }
  try {
    if (configure) await configure({ root, env });
    const instanceId = await restart();
    const openDb = () => new Database(path.join(root, 'data', 'workbench.db'), { timeout: 5_000 });
    return await action({ origin, root, env, buildId, openDb, ...(restartable ? { instanceId, restart } : {}),
      ...(monitorEventLoop ? { eventLoop } : {}) });
  } finally {
    if (server) await stopServer(server);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 300 });
  }
}

async function testImage(seed) {
  const width = 1700;
  const height = 1400;
  const pixels = Buffer.alloc(width * height * 3);
  let state = seed;
  for (let index = 0; index < pixels.length; index++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    pixels[index] = state >>> 24;
  }
  return await sharp(pixels, { raw: { width, height, channels: 3 } }).png({ compressionLevel: 1 }).toBuffer();
}

function addTaskFixtures(db, projects, provider, focus, shotId, sourceId) {
  const history = db.prepare("INSERT INTO execution_operations (id, operationKey, actorId, scopeType, scopeId, module, taskId, step, inputRevision, businessAttemptId, businessAttemptNo, inputHash, inputSnapshotJson, continuationKey, providerSnapshotJson, requiredPoolsJson, quoteJson, status, readySeq, createdAt, updatedAt) VALUES (?, ?, ?, 'project', ?, 'image', ?, 'submit', 'r1', ?, 1, 'speed-history', '{}', 'image.submit', ?, '[]', '{}', 'succeeded', ?, ?, ?)");
  const job = db.prepare("INSERT INTO jobs (id, projectId, inputImageId, providerId, model, prompt, size, status, createdAt) VALUES (?, ?, ?, ?, ?, ?, '1024x1024', 'needs_check', ?)");
  const scope = db.prepare("INSERT INTO team_resource_scopes (resourceType, resourceId, ownerUserId, visibility, parentType, parentId, rootType, rootId, createdAt, updatedAt) VALUES (?, ?, ?, 'private', 'project', ?, 'project', ?, ?, ?)");
  const owner = db.prepare("SELECT ownerUserId FROM team_resource_scopes WHERE resourceType='project' AND resourceId=?");
  const register = (kind, id, project) => scope.run(kind, id, owner.get(project.id).ownerUserId, project.id, project.id, stamp, stamp);
  db.transaction(() => {
    for (let index = 0; index < 500; index++) {
      const project = projects[index % projects.length];
      const id = 'speed-history-' + index;
      const at = new Date(Date.parse(stamp) + index * 1000).toISOString();
      history.run(id, id, owner.get(project.id).ownerUserId, project.id, id, id,
        JSON.stringify({ name: '基准历史供应商', model: 'gpt-image-2' }), 810000 + index, at, at);
    }
    job.run('speed-storyboard-job', focus.id, sourceId, provider.id, 'gpt-image-2', '基准分镜待确认', stamp);
    register('job', 'speed-storyboard-job', focus);
    db.prepare("UPDATE shots SET latestJobId=? WHERE id=?").run('speed-storyboard-job', shotId);
  })();
}

export async function activateFixtureAdministrator(service, api, admin, secrets = []) {
  const initialized = await exec(process.execPath, [
    'scripts/team-server/init-admin.mjs', '--employee-id', admin.id, '--name', '切页基准管理员',
  ], { env: service.env, windowsHide: true, timeout: 90_000 });
  const credential = /一次性凭据（仅显示本次）：(\S+)/.exec(initialized.stdout)?.[1];
  assert.ok(credential, '首管理员初始化未返回凭据');
  secrets.push(credential);
  return api.activate(admin.id, credential, admin.password);
}

export async function prepareFixtures(service, secrets) {
  const api = createUiAcceptanceApi(service.origin);
  const admin = { id: 'speed-admin', password: randomUUID() + 'Aa!9' };
  const employee = { id: 'speed-employee', password: randomUUID() + 'Aa!9' };
  secrets.push(admin.id, admin.password, employee.id, employee.password, service.root, service.origin);
  const adminSession = await activateFixtureAdministrator(service, api, admin, secrets);
  const created = await api.createEmployee(adminSession, { employeeId: employee.id, displayName: '切页基准员工' });
  secrets.push(created.credential);
  const employeeSession = await api.activate(employee.id, created.credential, employee.password);
  const provider = await api.createProvider(adminSession, { name: '切页基准隔离供应商', apiKey: 'fixture-offline-key' });
  const { stdout } = await exec(process.execPath, ['--no-warnings', '--experimental-loader',
    pathToFileURL(path.resolve('scripts/typescript-extension-loader.mjs')).href,
    path.resolve('scripts/final-edit-mixcut-real-project.fixture.ts')], {
    env: { ...service.env, STICKER_FIXTURE_TEAM_EMPLOYEE: employee.id, TEAM_PAGE_SPEED_AUDIBLE_FIXTURE: '1' }, windowsHide: true,
    timeout: 180_000, maxBuffer: 2 * 1024 * 1024,
  });
  const mixcut = JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
  const a = { id: mixcut.projectId, name: '真实 Mixcut E2E 项目', asset: '基准甲-场景图.png' };
  const oneClick = await api.json(employeeSession, '/api/projects', 'POST', {
    workflowType: 'one_click_film', storeCode: 'B店', productCode: 'SPEED-FILM',
    productionType: 'AI种草', editorName: '切页基准员工',
  });
  const projects = [a, oneClick];
  for (let index = 0; index < 48; index++) {
    const project = await api.createProject(employeeSession, {
      providerId: provider.id, productCode: 'SPEED-' + String(index).padStart(2, '0'), editorName: '切页基准员工',
    });
    projects.push(project);
  }
  const b = { ...projects.at(-1), asset: '基准乙-场景图.png' };
  const images = [];
  for (const [index, [project, usage, name]] of [
    [a, 'scene_seed', a.asset], [a, 'shot_source', '基准甲-原始分镜图.png'], [b, 'scene_seed', b.asset],
    [b, 'shot_source', '基准乙-原始分镜图.png'], [a, 'scene_gen', '基准甲-场景候选图.png'],
    [b, 'scene_gen', '基准乙-场景候选图.png'], [a, 'scene_gen', '基准甲-第二张场景候选图.png'],
  ].entries()) {
    const bytes = await testImage(fixtureSeed + index);
    const asset = await api.uploadProjectImage(employeeSession, project.id, { bytes, name, usage: usage === 'scene_gen' ? 'scene_seed' : usage });
    images.push({ id: asset.id, project, usage, name, sourceBytes: bytes.length });
    if ((usage === 'shot_source' && project === a) || usage === 'scene_gen') {
      const db = service.openDb();
      try {
        if (usage === 'scene_gen') {
          db.prepare("UPDATE image_assets SET role='output',usage='scene_gen' WHERE id=?").run(asset.id);
        } else {
          db.prepare('UPDATE shots SET sourceImageId=? WHERE id=?').run(asset.id, mixcut.shotsA[0]);
          db.prepare('UPDATE shot_sets SET createdAt=? WHERE id=?').run(stamp, mixcut.shotSetA);
          addTaskFixtures(db, projects, provider, a, mixcut.shotsA[0], asset.id);
        }
      } finally { db.close(); }
    }
  }
  const db = service.openDb();
  try {
    const source = images.find(image => image.project === a && image.usage === 'scene_seed');
    const ownerId = db.prepare("SELECT ownerUserId FROM team_resource_scopes WHERE resourceType='project' AND resourceId=?").pluck().get(a.id);
    const candidate = db.prepare("INSERT INTO jobs (id, projectId, inputImageId, providerId, model, prompt, size, status, outputImageId, createdAt) VALUES (?, ?, ?, ?, 'gpt-image-2', '基准场景候选', '1024x1024', 'succeeded', ?, ?)");
    const scope = db.prepare("INSERT INTO team_resource_scopes (resourceType, resourceId, ownerUserId, visibility, parentType, parentId, rootType, rootId, createdAt, updatedAt) VALUES ('job', ?, ?, 'private', 'project', ?, 'project', ?, ?, ?)");
    db.transaction(() => {
      for (const [index, image] of images.filter(image => image.project === a && image.usage === 'scene_gen').entries()) {
        const id = 'speed-scene-candidate-' + index;
        candidate.run(id, a.id, source.id, provider.id, image.id, stamp);
        scope.run(id, ownerId, a.id, a.id, stamp, stamp);
      }
    })();
  } finally { db.close(); }
  const projectViews = new Map();
  for (const project of [b, a]) projectViews.set(project.id, await api.json(employeeSession, '/api/projects/' + project.id));
  const media = [];
  for (const { project, id, usage, name, sourceBytes } of images) {
    const url = projectViews.get(project.id).images.find(asset => asset.id === id)?.imageUrl;
    assert.ok(url?.startsWith('/api/images/'), '测速图片需由正式受管接口提供');
    const response = await api.raw(employeeSession, url, { redirect: 'error' });
    assert.equal(response.status, 200, '测速账号必须能读取图片原件');
    const served = Buffer.from(await response.arrayBuffer());
    assert.ok(served.length >= 2 * 1024 * 1024, name + '的受管原件未达到 2 MiB');
    const info = await sharp(served).metadata();
    assert.ok(info.width && info.height, name + '的受管原件无法识别');
    media.push({ name, usage, width: info.width, height: info.height, sourceBytes, servedBytes: served.length });
  }
  return { a, b, oneClick, regularProjects: [a, ...projects.slice(2)], mixcut, admin, employee, media, provider, employeeSession,
    projectCount: projects.length, historyCount: 500 };
}
