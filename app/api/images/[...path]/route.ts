import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import { dataRoot } from '@/lib/data-root';
import { withTeamRoute } from '@/lib/team-service/route-wrapper';
import { fileResponse } from '@/lib/media-core/file-response';
import { imageThumbnailResponse } from '@/lib/media-core/image-thumbnail';
import { readRuntimeConfig } from '@/lib/team-service/config';
import { ResourceAccessError } from '@/lib/team-service/resource-scopes';


/** Only these subdirectories under storage/ are allowed to be served. */
const ALLOWED_DIRS = ['inputs', 'outputs', 'references', 'originals', 'processed'];

/** Only these image extensions are allowed. */
const ALLOWED_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp']);

/** Block any filename matching these patterns (db files, logs, etc.) */
const BLOCKED_PATTERNS = [
  /\.db$/,
  /\.db-/,
  /\.db\./,
  /^logs\//,
  /^logs$/,
];

async function __teamRouteGET(
  request: NextRequest,
  { params }: { params: Promise<{ path: string[] }> }
) {
  try {
    const { path: pathSegments } = await params;
    const relativePath = pathSegments.join('/');

    // 1. Check: must be inside one of the allowed subdirectories
    const serverMode = readRuntimeConfig().mode === 'server';
    // Controlled uploads live under team-files. Serving still goes through the
    // authenticated registry below; local mode must not expose this directory.
    const allowedPrefix = (serverMode && relativePath.startsWith('team-files/')) || ALLOWED_DIRS.some((dir) =>
      relativePath === dir || relativePath.startsWith(dir + '/')
    );
    if (!allowedPrefix) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    // 2. Check: block db files, log files, etc.
    if (BLOCKED_PATTERNS.some((p) => p.test(relativePath))) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    // 3. Check: extension must be an allowed image type
    const ext = path.extname(relativePath).toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    // 4. Resolve and prevent directory traversal
    const fullPath = path.join(dataRoot(), 'storage', relativePath);
    const resolvedPath = path.resolve(fullPath);
    const storagePath = path.resolve(path.join(dataRoot(), 'storage'));
    if (!resolvedPath.startsWith(storagePath)) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const relToStorage = path.relative(storagePath, resolvedPath);
    if (!serverMode && !ALLOWED_DIRS.some((dir) => relToStorage.startsWith(dir + path.sep))) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const thumbnail = new URL(request.url).searchParams.get('thumbnail');
    if (thumbnail === '1' || thumbnail === '240' || thumbnail === '480' || thumbnail === '1280') {
      return await imageThumbnailResponse(
        request,
        resolvedPath,
        thumbnail === '1' || thumbnail === '240' ? 240 : Number(thumbnail) as 480 | 1280,
        storagePath,
      );
    }
    if (serverMode) {
      const mimeTypes: Record<string, string> = {
        '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
      };
      return fileResponse(request, resolvedPath, mimeTypes[ext] || 'application/octet-stream');
    }

    if (!fs.existsSync(resolvedPath)) {
      return NextResponse.json({ error: 'Not found' }, { status: 404 });
    }

    const buffer = fs.readFileSync(resolvedPath);
    const mimeTypes: Record<string, string> = {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
    };

    return new NextResponse(buffer, {
      headers: {
        'Content-Type': mimeTypes[ext] || 'application/octet-stream',
        'Cache-Control': 'public, max-age=3600',
      },
    });
  } catch (err) {
    if (err instanceof ResourceAccessError || (err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return NextResponse.json({ error: 'Not found' }, { status: 404 });
    }
    return NextResponse.json({ error: 'Failed to read image' }, { status: 500 });
  }
}
export const GET = withTeamRoute('/api/images/[...path]', 'GET', __teamRouteGET);
