import { NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { listScriptProviderAdminMeta } from '@/lib/script-providers/store';
import { v4 as uuidv4 } from 'uuid';
import { withTeamRoute } from '@/lib/team-service/route-wrapper';


async function __teamRouteGET() {
  try {
    return NextResponse.json(listScriptProviderAdminMeta());
  } catch (err) {
    return NextResponse.json({ error: String(err) }, { status: 500 });
  }
}

async function __teamRoutePOST(request: Request) {
  try {
    const db = getDb();
    const body = await request.json();
    const id = uuidv4();
    const executionScope = body.executionScope ?? 'external';
    if (executionScope !== 'external' && executionScope !== 'company') {
      return NextResponse.json({ error: 'Invalid execution scope' }, { status: 400 });
    }

    db.prepare(`
      INSERT INTO script_providers
        (id, name, type, apiStyle, baseUrl, apiKey, model, keyEnv, baseUrlEnv, modelEnv, defaultBaseUrl, defaultModel, maxTokens, enabled, isBuiltin, supportsVision, visionCostPerRequest, executionScope)
      VALUES (?, ?, ?, ?, ?, ?, ?, '', '', '', ?, ?, ?, ?, 0, ?, ?, ?)
    `).run(
      id,
      body.name || '新脚本供应商',
      body.type || 'openai-compatible',
      body.apiStyle || 'openai-compatible',
      body.baseUrl || '',
      body.apiKey || '',
      body.model || '',
      '',
      '',
      Number(body.maxTokens || 8192),
      body.enabled === false ? 0 : 1,
      body.supportsVision ? 1 : 0,
      Math.max(0, Number(body.visionCostPerRequest || 0)),
      executionScope,
    );

    return NextResponse.json(listScriptProviderAdminMeta().find((p) => p.id === id));
  } catch (err) {
    return NextResponse.json({ error: String(err) }, { status: 500 });
  }
}
export const GET = withTeamRoute('/api/providers/script', 'GET', __teamRouteGET);
export const POST = withTeamRoute('/api/providers/script', 'POST', __teamRoutePOST);
