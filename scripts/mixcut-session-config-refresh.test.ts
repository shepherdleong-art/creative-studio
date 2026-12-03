import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readVideoPromptTemplates, readTeamModels } from '../lib/team-session-config.ts';
import { TeamViewCache } from '../lib/team-view-cache.ts';

const cache = new TeamViewCache('employee-a/session-1');
cache.seed('models:tts', [{ id: 'old-tts' }]);
cache.seed('models:script', [{ id: 'old-vision' }]);
cache.seed('video-prompt-templates', [{ id: 'old-template' }]);

const fetches: string[] = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = String(input);
  fetches.push(url);
  if (url.includes('kind=tts')) return Response.json([{ id: 'new-tts' }]);
  if (url.includes('kind=script')) return Response.json([{ id: 'new-vision' }]);
  if (url.includes('video-prompt-templates')) return Response.json([{ id: 'new-template' }]);
  return Response.json({ error: 'unexpected' }, { status: 404 });
}) as typeof fetch;

try {
  assert.deepEqual(await readTeamModels(cache, 'tts'), [{ id: 'old-tts' }]);
  assert.deepEqual(await readTeamModels(cache, 'script'), [{ id: 'old-vision' }]);
  assert.deepEqual(await readVideoPromptTemplates(cache), [{ id: 'old-template' }]);
  assert.equal(fetches.length, 0, 'seeded session configuration must be reused');

  const modelVersion = cache.modelVersion();
  cache.invalidateModels();
  assert.ok(cache.modelVersion() > modelVersion);
  assert.deepEqual(await readTeamModels(cache, 'tts'), [{ id: 'new-tts' }]);
  assert.deepEqual(await readTeamModels(cache, 'script'), [{ id: 'new-vision' }]);

  const templateVersion = cache.templateVersion();
  cache.invalidateVideoPromptTemplates();
  assert.ok(cache.templateVersion() > templateVersion);
  assert.deepEqual(await readVideoPromptTemplates(cache), [{ id: 'new-template' }]);
  assert.equal(fetches.length, 3, 'model and template revisions must force fresh session reads');
} finally {
  globalThis.fetch = originalFetch;
}

const panelSource = fs.readFileSync(
  path.resolve(import.meta.dirname, '../components/mixcut/MixcutPanel.tsx'),
  'utf8',
);
assert.match(panelSource, /cache\?\.modelVersion\(\)/);
assert.match(panelSource, /cache\?\.templateVersion\(\)/);
assert.match(
  panelSource,
  /void loadContext\([^;]+,\s*true,\s*true\)/,
  'MixcutPanel must refresh its workspace and TTS/vision providers when a session-config revision changes',
);
assert.match(panelSource, /refreshSessionConfig[\s\S]+setTtsProviders\(providersResult\)/);

console.log('mixcut session configuration refresh tests passed');
