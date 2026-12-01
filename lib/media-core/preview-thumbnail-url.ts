export function toPreviewThumbnailUrl(url: string, size: 240 | 480 = 480): string {
  if (!url.startsWith('/api/images/')) return url;
  const parsed = new URL(url, 'http://localhost');
  if (!parsed.pathname.startsWith('/api/images/')) return url;
  parsed.searchParams.set('thumbnail', size === 240 ? '1' : '480');
  return parsed.pathname + parsed.search + parsed.hash;
}
