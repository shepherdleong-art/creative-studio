export function toPreviewThumbnailUrl(url: string, size: 240 | 480 | 1280 = 480): string {
  if (!url.startsWith('/')) return url;
  const isImagePreview = (pathname: string) => pathname.startsWith('/api/images/')
    || pathname.startsWith('/api/script-studio/template-assets/');
  const parsed = new URL(url, 'http://localhost');
  if (!isImagePreview(parsed.pathname)) return url;
  parsed.searchParams.set('thumbnail', size === 240 ? '1' : String(size));
  return parsed.pathname + parsed.search + parsed.hash;
}
