import { NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { seedProviders } from '@/lib/seed';
import { describeImageProvider, listImageProviderAdminMeta, type ImageProviderAdminRow } from '@/lib/image-provider-admin';
import { v4 as uuidv4 } from 'uuid';
import { withTeamRoute } from '@/lib/team-service/route-wrapper';

async function __teamRouteGET() {
  try {
    seedProviders();
    return NextResponse.json(listImageProviderAdminMeta(getDb()));
  } catch (err) {
    return NextResponse.json({ error: String(err) }, { status: 500 });
  }
}

async function __teamRoutePOST(request: Request) {
  try {
    const db = getDb();
    const body = await request.json();

    const id = uuidv4();
    const provider = db.prepare<unknown[], ImageProviderAdminRow>(
      `INSERT INTO providers (id, name, baseUrl, apiKeyEnv, apiKey, model, type, enabled, defaultCostPerImage)
       VALUES (?, ?, ?, '', ?, ?, ?, 1, ?) RETURNING *`
    ).get(
      id,
      body.name || '新供应商',
      body.baseUrl || '',
      body.apiKey || '',
      body.model || 'gpt-image-2',
      body.type || 'openai-compatible',
      body.defaultCostPerImage || null
    );

    return NextResponse.json(describeImageProvider(provider!));
  } catch (err) {
    return NextResponse.json({ error: String(err) }, { status: 500 });
  }
}
export const GET = withTeamRoute('/api/providers', 'GET', __teamRouteGET);
export const POST = withTeamRoute('/api/providers', 'POST', __teamRoutePOST);
