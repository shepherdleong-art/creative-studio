import assert from 'node:assert/strict';

const ids = {
  storyboard: 'speed-storyboard-job',
  scene: 'speed-scene-deferred-job',
  script: 'speed-script-running-task',
  video: 'speed-video-running-job',
  rework: 'speed-rework-running-job',
  reworkGroup: 'speed-rework-group',
  reworkVariant: 'speed-rework-variant',
  reworkClip: 'speed-rework-clip',
  single: 'speed-single-prepare-job',
  batch: 'speed-batch-running-task',
};
const scriptModel = '切页基准活跃脚本模型';
const batchName = '切页基准运行批次';
const sceneWaitUntil = '2099-01-01T00:00:00.000Z';

function addScope(db, type, id, parentType, parentId, now) {
  const result = db.prepare(`
    INSERT INTO team_resource_scopes
      (resourceType, resourceId, ownerUserId, visibility, parentType, parentId, rootType, rootId, createdAt, updatedAt)
    SELECT ?, ?, ownerUserId, 'private', resourceType, resourceId, rootType, rootId, ?, ?
    FROM team_resource_scopes
    WHERE resourceType=? AND resourceId=? AND deletedAt IS NULL
  `).run(type, id, now, now, parentType, parentId);
  assert.equal(result.changes, 1, '测速夹具必须继承已登记的团队资源');
}

function seedSceneQueue(db, { projectId, providerId, employeeId, sceneImageId, now }) {
  db.prepare(`
    INSERT INTO jobs (id, projectId, inputImageId, providerId, model, prompt, status, createdAt)
    VALUES (?, ?, ?, ?, 'gpt-image-2', '基准场景等待供应商名额', 'deferred', ?)
  `).run(ids.scene, projectId, sceneImageId, providerId, now);
  addScope(db, 'job', ids.scene, 'project', projectId, now);
  const owner = db.prepare('SELECT id FROM team_users WHERE employeeId=?').pluck().get(employeeId);
  assert.ok(owner, '测速员工必须已登记');

  // The real queue stays running while its deferred job is ineligible. The
  // legacy claimer checks this submission row's updatedAt before claiming it.
  db.prepare(`
    INSERT INTO execution_operations (
      id, operationKey, actorId, scopeType, scopeId, module, taskId, step, inputRevision,
      businessAttemptId, businessAttemptNo, inputHash, inputSnapshotJson, continuationKey,
      providerSnapshotJson, requiredPoolsJson, quoteJson, status, readySeq, createdAt, updatedAt
    ) VALUES (?, ?, ?, 'project', ?, 'image', ?, 'submit', 'r0', ?, 1, 'speed-fixture', '{}',
      'image.submit', '{}', '[]', '{}', 'deferred', (SELECT COALESCE(MAX(readySeq), 0) + 1 FROM execution_operations), ?, ?)
  `).run(ids.scene, 'image/' + ids.scene + '/submit/r0', owner, projectId, ids.scene, ids.scene, now, sceneWaitUntil);
}

function seedScript(db, projectId, now) {
  db.prepare(`
    INSERT INTO script_studio_tasks
      (id, projectId, requestKey, mode, inputSnapshotJson, requestedCount, status, currentStage, leaseUntil, createdAt, updatedAt)
    VALUES (?, ?, ?, 'reuse', ?, 1, 'running', 'plan', ?, ?, ?)
  `).run(ids.script, projectId, ids.script, JSON.stringify({ providerModel: scriptModel }), sceneWaitUntil, now, now);
  addScope(db, 'script_studio_task', ids.script, 'project', projectId, now);
  db.prepare(`
    INSERT INTO script_studio_task_stages (id, taskId, seq, stage, status, startedAt)
    VALUES (?, ?, 1, 'plan', 'running', ?)
  `).run(ids.script + '-plan', ids.script, now);
}

function seedVideo(db, { jobId, projectId, shotSetId, shotId, sourceImageId, providerId, now }) {
  db.prepare(`
    INSERT INTO video_jobs
      (id, projectId, shotSetId, shotId, sourceImageId, providerId, model, prompt, durationSec, status, startedAt, createdAt)
    VALUES (?, ?, ?, ?, ?, ?, 'fixture-video', '基准视频正在生成', 5, 'running', ?, ?)
  `).run(jobId, projectId, shotSetId, shotId, sourceImageId, providerId, now, now);
  addScope(db, 'video_job', jobId, 'project', projectId, now);
}

function seedRework(db, { projectId, shotSetId, shotId, now }) {
  const historyId = 'speed-rework-original';
  const filename = '基准返工原始镜头.mp4';
  const candidate = {
    id: historyId, file: filename, prompt: '基准原始运镜',
    providerId: 'fixture-video',
    provenance: { imageProvider: 'fixture-image', imagePrompt: '基准分镜返工提示词' },
  };
  const manifest = { shots: [{ id: ids.reworkClip, selectedCandidateId: historyId, candidates: [candidate] }] };
  const spec = {
    template: { id: 'classic' },
    audio: { music: { inSec: 0, gainDb: 0, fadeInSec: 0, fadeOutSec: 0 } },
    classic: { cover: {}, labels: [], callouts: [], outro: {} },
    subtitles: [],
  };
  db.prepare(`
    INSERT INTO final_edit_groups
      (id, projectId, scriptDraftId, shotSetId, scriptSnapshotJson, narrationHash, narrationConfigJson,
       coverTitleJson, textStylesJson, status, phase, createdAt, updatedAt)
    VALUES (?, ?, '', ?, '{}', 'speed-rework', '{}', '{}', '{}', 'ready', 'ready', ?, ?)
  `).run(ids.reworkGroup, projectId, shotSetId, now, now);
  addScope(db, 'final_group', ids.reworkGroup, 'shot_set', shotSetId, now);
  const timeline = JSON.stringify({ fps: 24, introFrames: 20, bodyFrames: 0, clips: [] });
  db.prepare(`
    INSERT INTO final_edit_variants (id, groupId, indexNum, outputPreset, timelineJson, bgmJson, coverJson, createdAt, updatedAt)
    VALUES (?, ?, 0, '3x4', ?, '{}', '{}', ?, ?)
  `).run(ids.reworkVariant, ids.reworkGroup, timeline, now, now);
  addScope(db, 'final_variant', ids.reworkVariant, 'final_group', ids.reworkGroup, now);
  db.prepare(`
    INSERT INTO final_edit_film_bindings
      (id, importKey, importHash, projectId, shotSetId, groupId, variantId, specJson, candidatesJson,
       manifestJson, inputHashesJson, managedRootRelative, deliveryDir, baseName, reviewToken, createdAt)
    VALUES ('speed-rework-binding', 'speed-rework-import', 'speed-fixture', ?, ?, ?, ?, ?, ?, ?, '{}',
      'fixtures/mixcut-real', 'fixtures/mixcut-real', '基准返工成片', 'speed-rework-fixture-token', ?)
  `).run(projectId, shotSetId, ids.reworkGroup, ids.reworkVariant, JSON.stringify(spec),
    JSON.stringify([{ clipId: ids.reworkClip, shotId, videoJobId: historyId, file: filename, approvedRangeSec: [0, 5] }]),
    JSON.stringify(manifest), now);
}

function seedBatch(db, { projectId, batchId, now }) {
  const versionId = 'speed-batch-version';
  const scriptId = 'speed-batch-script';
  const snapshotId = 'speed-batch-script-snapshot';
  const title = '切页基准批量口播';
  const script = '这个基准任务使用隔离的口播数据和固定的等待状态。';
  db.prepare(`
    INSERT INTO batch_production_versions (id, batchId, versionNumber, copyCount, createdAt)
    VALUES (?, ?, 1, 1, ?)
  `).run(versionId, batchId, now);
  addScope(db, 'batch_version', versionId, 'batch', batchId, now);
  db.prepare(`
    INSERT INTO batch_scripts (id, projectId, sourceKind, sourceId, title, bodyText, sourceVersion, createdAt, updatedAt)
    VALUES (?, ?, 'external', ?, ?, ?, '1', ?, ?)
  `).run(scriptId, projectId, scriptId, title, script, now, now);
  addScope(db, 'batch_script', scriptId, 'project', projectId, now);
  db.prepare(`
    INSERT INTO batch_script_snapshots (id, batchVersionId, sourceScriptId, title, bodyText, sourceVersion, copyCount, createdAt)
    VALUES (?, ?, ?, ?, ?, '1', 1, ?)
  `).run(snapshotId, versionId, scriptId, title, script, now);
  db.prepare(`
    INSERT INTO batch_tasks
      (id, projectId, batchId, workType, targetKind, targetId, status, expectedState, attemptCount, createdAt, updatedAt)
    VALUES (?, ?, ?, 'narration', 'script_snapshot', ?, 'running', 'running', 1, ?, ?)
  `).run(ids.batch, projectId, batchId, snapshotId, now, now);
  addScope(db, 'batch_task', ids.batch, 'batch', batchId, now);
  db.prepare(`
    INSERT INTO batch_task_attempts
      (id, taskId, attemptNumber, status, claimedBy, leaseExpiresAt, heartbeatAt, startedAt, createdAt)
    VALUES (?, ?, 1, 'running', 'speed-fixture', ?, ?, ?, ?)
  `).run(ids.batch + '-attempt', ids.batch, sceneWaitUntil, now, now, now);
  db.prepare("UPDATE batch_productions SET status='running', currentVersionId=? WHERE id=?").run(versionId, batchId);
}

export async function seedActiveFixtures({
  api, employeeSession, employeeId, openDatabase, projectA, projectB, mixcut, provider, env, root,
}) {
  const origin = new URL(api.baseUrl);
  assert.ok(origin.protocol === 'http:' && origin.hostname === '127.0.0.1'
    && /^speed-benchmark-/.test(env.CREATIVE_STUDIO_DEPLOYMENT_ID)
    && env.CREATIVE_STUDIO_DATA_ROOT === root, '活跃任务夹具只可写入本次隔离服务');
  const get = (pathname) => api.json(employeeSession, pathname);
  const projectPathA = '/api/projects/' + projectA.id;
  const projectPathB = '/api/projects/' + projectB.id;
  const b = await get(projectPathB);
  const sceneSource = b.images.find(asset => asset.usage === 'scene_seed');
  const shotSource = b.images.find(asset => asset.usage === 'shot_source');
  assert.ok(sceneSource?.id && shotSource?.id, '乙项目必须先准备受管场景图和原始分镜图');
  const reworkSet = await api.json(employeeSession, projectPathB + '/shot-sets', 'POST', {
    name: '切页基准返工分镜组', shotImageIds: [shotSource.id],
  });
  const { shots: [reworkShot] } = await get('/api/shot-sets/' + reworkSet.id);
  const batch = await api.json(employeeSession, '/api/batch-production/batches', 'POST', {
    projectId: projectA.id, name: batchName,
  }, 201);
  const scriptTaskPath = projectPathA + '/script-studio/tasks';
  await get(scriptTaskPath + '?limit=10');
  const now = new Date().toISOString();
  const db = openDatabase();
  try {
    db.transaction(() => {
      seedSceneQueue(db, { projectId: projectB.id, providerId: provider.id, employeeId, sceneImageId: sceneSource.id, now });
      seedScript(db, projectA.id, now);
      const aVideo = db.prepare('SELECT sourceImageId, providerId FROM video_jobs WHERE id=?').get(mixcut.videosA[0]);
      assert.ok(aVideo, '甲项目必须先准备可播放视频');
      seedVideo(db, { ...aVideo, jobId: ids.video, projectId: projectA.id, shotSetId: mixcut.shotSetA, shotId: mixcut.shotsA[0], now });
      seedVideo(db, {
        jobId: ids.rework, projectId: projectB.id, shotSetId: reworkSet.id, shotId: reworkShot.id,
        sourceImageId: shotSource.id, providerId: aVideo.providerId, now,
      });
      seedRework(db, { projectId: projectB.id, shotSetId: reworkSet.id, shotId: reworkShot.id, now });
      seedBatch(db, { projectId: projectA.id, batchId: batch.id, now });
    })();
  } finally {
    db.close();
  }

  const reworkPath = '/api/final-edit-groups/' + ids.reworkGroup + '/rework/' + ids.reworkClip;
  const shotSetPath = '/api/shot-sets/' + mixcut.shotSetA;
  const batchPath = '/api/batch-production/batches/' + batch.id;
  const singleJobPath = '/api/final-edit-jobs/' + ids.single;
  const readBatch = (part) => get(batchPath + '/' + part + '?projectId=' + projectA.id);
  const active = {
    scene: { projectId: projectB.id, intervalMs: 2000, paths: [projectPathB, projectPathB + '/run'] },
    storyboard: { projectId: projectA.id, shotSetId: mixcut.shotSetA, jobId: ids.storyboard,
      intervalMs: 2500, paths: [shotSetPath, projectPathA + '/shot-sets'] },
    script: { projectId: projectA.id, taskId: ids.script, model: scriptModel,
      intervalMs: 1200, paths: [scriptTaskPath + '/' + ids.script] },
    video: { projectId: projectA.id, shotSetId: mixcut.shotSetA, jobId: ids.video,
      intervalMs: 3000, paths: [shotSetPath + '/video-jobs'] },
    rework: { projectId: projectB.id, shotSetId: reworkSet.id, groupId: ids.reworkGroup, clipId: ids.reworkClip,
      intervalMs: 1800, paths: [reworkPath],
      urls: Object.fromEntries(['storyboard', 'video'].map(tab => [tab,
        '/projects/' + projectB.id + '?tab=' + tab + '&filmGroup=' + ids.reworkGroup + '&filmClip=' + ids.reworkClip,
      ])) },
    single: { projectId: projectA.id, shotSetId: mixcut.shotSetA, groupId: mixcut.groupId, jobId: ids.single,
      intervalMs: 1500, paths: [singleJobPath],
      url: '/projects/' + projectA.id + '?tab=final-edit&filmShotSet=' + mixcut.shotSetA },
    batch: { projectId: projectA.id, batchId: batch.id, name: batchName,
      intervalMs: 3000, paths: [batchPath + '/tasks', batchPath + '/workspace'] },
  };
  await api.json(employeeSession, projectPathB + '/run', 'POST', { action: 'start' });
  assert.equal((await get(projectPathB + '/run')).queueStatus, 'running', '场景队列必须真实运行');
  assert.ok((await get(shotSetPath)).shots.some(shot => shot.latestJobId === ids.storyboard && shot.jobStatus === 'needs_check'));
  assert.equal((await get(active.script.paths[0])).task.status, 'running');
  assert.ok((await get(active.video.paths[0])).jobs.some(job => job.id === ids.video && job.status === 'running'));
  assert.ok((await get(reworkPath)).videoJobs.some(job => job.id === ids.rework && job.status === 'running'));
  assert.ok((await readBatch('tasks')).tasks.some(task => task.id === ids.batch && task.status === 'running'));
  assert.equal((await readBatch('workspace')).batch.id, batch.id);

  // The ready timeline powers the audible preview. Add the newer prepare job
  // only after the browser has measured that timeline and its return path.
  async function activateSingle() {
    await get(projectPathA + '/final-edit/context?shotSetId=' + mixcut.shotSetA);
    const startedAt = new Date().toISOString();
    const db = openDatabase();
    try {
      db.transaction(() => {
        db.prepare(`
          INSERT INTO final_edit_jobs
            (id, projectId, groupId, kind, status, phase, requestKey, inputSnapshotJson, startedAt, createdAt)
          VALUES (?, ?, ?, 'prepare', 'running', 'analyzing', ?, '{}', ?, ?)
        `).run(ids.single, projectA.id, mixcut.groupId, ids.single, startedAt, startedAt);
        addScope(db, 'final_job', ids.single, 'project', projectA.id, startedAt);
      })();
    } finally {
      db.close();
    }
    assert.equal((await get(singleJobPath)).status, 'running');
  }
  return { ...active, activateSingle };
}
