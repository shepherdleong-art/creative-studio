// node scripts/packaging-preview-template-switch.test.ts
/* eslint-disable @typescript-eslint/no-explicit-any -- isolated route fixture uses hydrated view-shaped objects */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import ts from 'typescript';

const root = process.cwd();
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'packaging-template-switch-'));
const templateDir = path.join(temp, 'overlay-journal');
fs.mkdirSync(templateDir, { recursive: true });
fs.writeFileSync(path.join(templateDir, 'index.html'), '<!doctype html><html><head></head><body>new-template</body></html>');

const oldResolution = {
  schemaVersion: 1 as const,
  status: 'resolved' as const,
  inputHash: 'a'.repeat(64),
  runtimeBundleVersion: 2,
  geometryManifestHash: 'b'.repeat(64),
  outputWidth: 1080,
  outputHeight: 1440,
  elements: {},
  validation: { frameCount: 1, digest: 'old-template' },
};
const newHash = 'c'.repeat(64);
const group: Record<string, any> = {
  id: 'group-switch',
  projectId: 'project-switch',
  coverTitle: { primary: { text: '标题' }, secondary: { text: '副标题' } },
  subtitleCues: [],
  totalDurationUs: 6_000_000,
  variants: [{
    id: 'variant-switch',
    outputPreset: '3x4',
    cover: { sourceKey: null, sourceUrl: '', frameTimeUs: 0, framing: { scale: 1, offsetX: 0, offsetY: 0 } },
    layoutInputHash: newHash,
  }],
  packaging: {
    enabled: true,
    template: 'overlay-journal',
    varsOverrides: {},
    pointCues: [{ id: 'p1', text: '卖点', startSec: 1, endSec: 2 }],
    pointCuesMode: 'timed',
    pointCuesKey: 'cues-key',
    layoutRuntimeBundleVersion: 2,
    layoutResolution: oldResolution,
  },
};

let frozenBundleLoads = 0;
let lastResourcesConfig: Record<string, any> | null = null;
const resources = {
  packagingDir: temp,
  templateDir,
  fontRoot: path.join(temp, 'fonts'),
  baseHref: '/new-template/',
  sharedAssetUrl: () => null,
  previewWoff2: () => null,
  readAsset: () => null,
};
const dependencies: Record<string, any> = {
  '@/lib/media-core/packaging-edit-bridge': { PACKAGING_EDIT_BRIDGE_JS: '' },
  '@/lib/media-core/packaging-sticker-edit-bridge': { PACKAGING_STICKER_EDIT_BRIDGE_JS: '' },
  'next/server': { NextResponse: { json: (body: unknown, init?: ResponseInit) => Response.json(body, init) } },
  '@/lib/db': {
    getDb: () => ({
      prepare: () => ({
        get: () => ({ name: '模板切换项目', productCode: 'SWITCH-1' }),
      }),
    }),
  },
  '@/lib/data-root': { dataRoot: () => temp },
  '@/lib/final-edit/errors': {
    FinalEditError: class FinalEditError extends Error {
      code: string;
      status: number;
      constructor(code: string, message: string, status = 400) {
        super(message);
        this.code = code;
        this.status = status;
      }
    },
  },
  '@/lib/final-edit/http': { finalEditErrorResponse: (error: any) => Response.json({ error: error?.code, message: error?.message }, { status: error?.status ?? 500 }) },
  '@/lib/final-edit/cover-frame': { materializeCoverFrame: async () => { throw new Error('not used'); } },
  '@/lib/final-edit/packaging-color': { extractAccentColorsFromImage: async () => [] },
  '@/lib/final-edit/packaging-vars': {
    buildPackagingVars: () => ({ title: '标题', subtitle: '副标题', point1: '', point2: '', point3: '', accent1: '', accent2: '', accent3: '' }),
    DEFAULT_PACKAGING_TEMPLATE: 'overlay-poster',
  },
  '@/lib/final-edit/packaging-cues': {
    computePointCuesKey: () => 'cues-key',
    ensurePackagingPointCues: async () => ({ pointCues: [], pointCuesKey: 'cues-key', mode: 'timed' }),
    loadGroupNarrationText: () => '',
  },
  '@/lib/final-edit/packaging': {
    buildTimelineVars: () => ({ title: '标题' }),
    loadProjectPackagingData: () => ({}),
    resolvePackagingDir: () => temp,
    resolvePackagingTemplateDir: () => templateDir,
  },
  '@/lib/final-edit/packaging-font': { buildConfigFontFacesCss: () => '' },
  '@/lib/final-edit/packaging-palette': {
    extractPackagingPalette: async () => null,
    resolveTemplateHueMode: () => 'warm',
  },
  '@/lib/final-edit/runtime': { getFinalEditWorkspace: () => ({ load: () => group }) },
  '@/lib/media-core/render-contract': { FINAL_EDIT_INTRO_DURATION_US: 833_333 },
  '@/lib/team-service/route-wrapper': { withTeamRoute: (_route: string, _method: string, handler: unknown) => handler },
  '@/lib/media-core/packaging-sticker-assets': { resolvePackagingStickerAssets: () => ({}) },
  '@/lib/media-core/packaging-preview-resources': {
    packagingPreviewResources: (config: Record<string, any>) => {
      frozenBundleLoads += 1;
      lastResourcesConfig = config;
      return resources;
    },
    rewritePackagingPreviewResources: (html: string) => html,
    sharedPackagingStickerAssets: (assets: unknown) => assets,
    registerPackagingPreviewBundle: () => undefined,
  },
  '@/lib/final-edit/types': {
    OUTPUT_PRESETS: {
      '3x4': { width: 1080, height: 1440 },
      '9x16': { width: 1080, height: 1920 },
      '16x9': { width: 1920, height: 1080 },
    },
  },
};

const source = fs.readFileSync(path.join(root, 'app/api/final-edit-groups/[id]/packaging-preview/route.ts'), 'utf8');
const compiled = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
}).outputText;
const routeModule = { exports: {} as Record<string, any> };
const require = createRequire(import.meta.url);
new Function('require', 'module', 'exports', compiled)(
  (name: string) => dependencies[name] ?? require(name),
  routeModule,
  routeModule.exports,
);

const url = 'https://studio.example.test/api/final-edit-groups/group-switch/packaging-preview?variantId=variant-switch&template=overlay-journal&format=html&sync=1&edit=1';
const readPreview = () => routeModule.exports.GET(new Request(url), { params: Promise.resolve({ id: 'group-switch' }) });

try {
  const pending = await readPreview();
  const pendingBody = await pending.text();
  assert.equal(pending.status, 200, pendingBody);
  assert.equal(pending.headers.get('Cache-Control'), 'no-store');
  assert.match(pendingBody, /data-packaging-layout-pending/);
  assert.equal(frozenBundleLoads, 0, 'pending template switch must not load the old frozen bundle');
  const metadata = await routeModule.exports.GET(
    new Request('https://studio.example.test/api/final-edit-groups/group-switch/packaging-preview?variantId=variant-switch&template=overlay-journal&format=json&metadata=1'),
    { params: Promise.resolve({ id: 'group-switch' }) },
  );
  assert.equal(metadata.status, 200, 'metadata JSON must remain usable during the pending window');
  assert.equal((await metadata.json()).layoutResolution.inputHash, oldResolution.inputHash);
  assert.equal(frozenBundleLoads, 0, 'metadata JSON must not load frozen preview resources');

  group.packaging.layoutResolution = {
    ...oldResolution,
    inputHash: newHash,
    geometryManifestHash: 'd'.repeat(64),
    validation: { frameCount: 2, digest: 'new-template' },
  };
  const ready = await readPreview();
  assert.equal(ready.status, 200);
  const readyHtml = await ready.text();
  assert.doesNotMatch(readyHtml, /data-packaging-layout-pending/);
  assert.match(readyHtml, /new-template/);
  assert.equal(frozenBundleLoads, 1, 'pending returns before resource load; the ready preview loads the new bundle once');
  const observedConfig = lastResourcesConfig as Record<string, any> | null;
  assert.equal(observedConfig?.template, 'overlay-journal');
  assert.equal(observedConfig?.layoutResolution?.inputHash, newHash);
  console.log('PASS: template switch returns pending before frozen resources, then loads the new template/hash');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
