import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const childFlag = 'CREATIVE_STUDIO_SCRIPT_PROVIDER_SEED_TEST_CHILD';

if (process.env[childFlag] !== '1') {
  const result = spawnSync(process.execPath, [
    '--no-warnings',
    '--experimental-loader',
    pathToFileURL(path.resolve('scripts/typescript-extension-loader.mjs')).href,
    '--experimental-strip-types',
    fileURLToPath(import.meta.url),
  ], {
    cwd: process.cwd(),
    env: { ...process.env, [childFlag]: '1' },
    encoding: 'utf8',
  });
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  if (result.status !== 0) process.exitCode = result.status ?? 1;
} else {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'creative-studio-script-provider-seed-'));
  process.env.CREATIVE_STUDIO_DATA_ROOT = dataRoot;
  let closeDatabase: (() => void) | undefined;

  try {
    const { closeDb, getDb } = await import('../lib/db.ts');
    const { COMPANY_LITELLM_BASE_URL, seedScriptProviders } = await import('../lib/seed.ts');
    const { listScriptProviderAdminMeta, listScriptProviderMeta } = await import('../lib/script-providers/store.ts');
    const { listOneClickFilmVisionProviders } = await import('../lib/one-click-film/analysis.ts');
    closeDatabase = closeDb;

    seedScriptProviders();
    const db = getDb();
    db.prepare(`UPDATE script_providers SET type = '' WHERE id = 'gpt'`).run();
    db.prepare(`
      UPDATE script_providers
      SET name = ?, type = ?, apiStyle = ?, model = ?, maxTokens = ?
      WHERE id = 'kimi'
    `).run('自定义 Kimi', 'anthropic-messages', 'anthropic-messages', 'kimi-k2.6', 8192);

    seedScriptProviders();

    assert.deepEqual(
      db.prepare(`SELECT type FROM script_providers WHERE id = 'gpt'`).get(),
      { type: 'openai-compatible' },
      '存量 gpt 行缺少 type 时必须补种为 openai-compatible，保证公司 GPT 用量身份可匹配',
    );

    assert.deepEqual(
      db.prepare(`
        SELECT name, type, apiStyle, model, maxTokens
        FROM script_providers
        WHERE id = 'kimi'
      `).get(),
      {
        name: '自定义 Kimi',
        type: 'anthropic-messages',
        apiStyle: 'anthropic-messages',
        model: 'kimi-k2.6',
        maxTokens: 8192,
      },
      '内置供应商播种不得覆盖用户保存的名称、协议、模型或最大输出 Token',
    );
    assert.equal(
      listScriptProviderMeta().find((provider) => provider.id === 'kimi')?.name,
      '自定义 Kimi',
      '运行时脚本供应商列表必须展示用户修改后的名称',
    );
    assert.equal(
      listScriptProviderAdminMeta().find((provider) => provider.id === 'company-deepseek-v4-1-flash-openai')?.baseUrl,
      COMPANY_LITELLM_BASE_URL,
      '管理员脚本供应商列表必须返回 baseUrl，防止编辑保存时覆盖清空',
    );

    const deepSeek = db.prepare(`
      SELECT id, name, type, apiStyle, baseUrl, model, enabled, isBuiltin, executionScope, supportsVision
      FROM script_providers
      WHERE id = 'company-deepseek-v4-1-flash-openai'
    `).get();
    assert.deepEqual(deepSeek, {
      id: 'company-deepseek-v4-1-flash-openai',
      name: 'DeepSeek V4.1 Flash',
      type: 'openai-compatible',
      apiStyle: 'openai-compatible',
      baseUrl: COMPANY_LITELLM_BASE_URL,
      model: 'DeepSeek-V4-1-Flash-OpenAi',
      enabled: 1,
      isBuiltin: 1,
      executionScope: 'company',
      supportsVision: 1,
    }, '公司 DeepSeek V4.1 Flash 视觉模型必须随默认脚本供应商自动补种');

    assert.deepEqual(
      listOneClickFilmVisionProviders().map((provider) => provider.id),
      ['company-deepseek-v4-1-flash-openai', 'gpt'],
      '一键成片默认视觉分析模型应优先选中公司 DeepSeek，再回退到公司 Luna',
    );

    // Exercise the real DELETE route, then the same seeding used by every list request.
    const ts = await import('typescript');
    const routeSource = fs.readFileSync(path.resolve('app/api/providers/script/[id]/route.ts'), 'utf8');
    const compiled = ts.transpileModule(routeSource, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
    const route: { DELETE?: (request: unknown, context: unknown) => Promise<Response> } = {};
    new Function('require', 'exports', compiled)((id: string) => {
      if (id === 'next/server') return { NextResponse: { json: Response.json } };
      if (id === '@/lib/db') return { getDb: () => db };
      if (id === '@/lib/script-providers/store') return {};
      if (id === '@/lib/team-service/route-wrapper') return { withTeamRoute: (_path: string, _method: string, handler: unknown) => handler };
      throw new Error(`Unexpected import: ${id}`);
    }, route);
    const deleted = await route.DELETE!(null, { params: Promise.resolve({ id: 'gemini' }) });
    assert.equal(deleted.status, 200, '内置但不用的脚本供应商也应允许删除');
    const deletedDeepSeek = await route.DELETE!(null, { params: Promise.resolve({ id: 'company-deepseek-v4-1-flash-openai' }) });
    assert.equal(deletedDeepSeek.status, 200, '内置的公司 DeepSeek 供应商也应允许删除');
    seedScriptProviders();
    assert.equal(db.prepare('SELECT id FROM script_providers WHERE id = ?').get('gemini'), undefined,
      '删除后刷新列表或重启不得自动补回供应商');
    assert.equal(db.prepare('SELECT id FROM script_providers WHERE id = ?').get('company-deepseek-v4-1-flash-openai'), undefined,
      '删除后的公司 DeepSeek 供应商不得自动补回');
    assert.ok(db.prepare('SELECT id FROM script_providers WHERE id = ?').get('gpt'));

    // 模拟团队服务器使用自定义本机 LiteLLM 端口与密钥：清除抑制后补种 DeepSeek 必须沿用公司 gpt 行的回环连接。
    db.prepare(`DELETE FROM script_provider_seed_suppressions WHERE providerId = 'company-deepseek-v4-1-flash-openai'`).run();
    db.prepare(`
      UPDATE script_providers SET baseUrl = 'http://127.0.0.1:4199', apiKey = 'sk-team-litellm'
      WHERE id = 'gpt' AND executionScope = 'company'
    `).run();
    seedScriptProviders();
    assert.deepEqual(
      db.prepare(`SELECT baseUrl, apiKey FROM script_providers WHERE id = 'company-deepseek-v4-1-flash-openai'`).get(),
      { baseUrl: 'http://127.0.0.1:4199', apiKey: 'sk-team-litellm' },
      '补种公司 DeepSeek 必须沿用已有公司 gpt 行的本机 LiteLLM 端口与密钥',
    );

  } finally {
    closeDatabase?.();
    fs.rmSync(dataRoot, { recursive: true, force: true });
  }

  console.log('script provider seed tests passed');
}
