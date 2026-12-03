import fs from 'node:fs';
import path from 'node:path';
import { buildTimelineVars } from './packaging-runtime.ts';
import {
  packagingPreviewResources,
  registerPackagingPreviewBundle,
  rewritePackagingPreviewResources,
  sharedPackagingStickerAssets,
} from './packaging-preview-resources.ts';
import { buildConfigFontFacesCss } from './packaging-font.ts';
import type { FinalEditPackagingConfig, PackagingVars } from './packaging-vars.ts';
import { PACKAGING_EDIT_BRIDGE_JS } from './packaging-edit-bridge.ts';
import type { PackagingPalette } from './packaging-palette.ts';
import { resolvePackagingStickerAssets } from './packaging-sticker-assets.ts';
import { PACKAGING_STICKER_EDIT_BRIDGE_JS } from './packaging-sticker-edit-bridge.ts';

/** Shared transparent preview. The parent owns time; editor messages are checked against the iframe source. */
export function packagingPreviewHtml(input: {
  config: FinalEditPackagingConfig; vars: PackagingVars; totalSec: number; coverSec: number;
  palette?: PackagingPalette | null; edit?: boolean; resourceUrl?: string;
  staticCover?: boolean;
  coverEnabled?: boolean;
}): string {
  const resources = packagingPreviewResources(input.config, input.resourceUrl);
  const { packagingDir, templateDir: dir, fontRoot, baseHref } = resources;
  const stickerAssets = sharedPackagingStickerAssets(
    resolvePackagingStickerAssets({ packagingDir, template: input.config.template, stickers: input.config.stickers }),
    resources,
  );
  const vars = buildTimelineVars({ vars: input.vars, totalSec: input.totalSec, coverSec: input.coverSec,
    pointCues: input.config.pointCues ?? [], staticCover: input.staticCover,
    pointCuesMode: input.config.pointCuesMode ?? 'none', layouts: input.config.layouts,
    pointCuesLayoutVersion: input.config.pointCuesLayoutVersion,
    layoutRuntimeBundleVersion: input.config.layoutRuntimeBundleVersion,
    layoutResolution: input.config.layoutResolution,
    stickers: input.config.stickers, stickerDefaults: input.config.stickerDefaults, stickerAssets, template: input.config.template });
  if (input.coverEnabled === false) vars.hideCover = true;
  const json = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c');
  let bridge = PACKAGING_EDIT_BRIDGE_JS
    // srcDoc 的 location.origin 为 "null"，但继承父页源；明确以同源父页为消息目标。
    .replace("p.__packagingEditCommit(pointId, payload, payload);", "p.postMessage({type:'packaging:layout',id:pointId,layout:payload},p.location.origin);")
    .replace("p && typeof p.__packagingEditCommit === 'function'", 'p')
    .replace("p.__packagingEditText(pid, { left: r.left, top: r.top, width: r.width, height: r.height });", "p.postMessage({type:'packaging:text',id:pid,rect:{left:r.left,top:r.top,width:r.width,height:r.height}},p.location.origin);")
    .replace("p && typeof p.__packagingEditText === 'function'", 'p');
  if (!input.edit) bridge = '';
  const stickerBridge = input.edit ? PACKAGING_STICKER_EDIT_BRIDGE_JS : '';
  const head = `<base href="${baseHref}"><style>:root{color-scheme:light}html,body{background:transparent!important;background-image:none!important}</style>${buildConfigFontFacesCss(input.config, fontRoot)}<script>window.__hyperframes={getVariables:()=>(${json(vars)})};${input.palette ? `window.__palette=${json(input.palette)};` : ''}</script>`;
  const replay = input.config.layoutResolution?.status === 'resolved'
    ? `<script src="${resources.sharedAssetUrl('auto-layout/replay.js') ?? 'auto-layout/replay.js'}"></script>`
    : '';
  const templateHtml = rewritePackagingPreviewResources(fs.readFileSync(path.join(dir, 'index.html'), 'utf8'), resources);
  const html = templateHtml.replace('<head>', `<head>${head}`).replace('</body>', `<script>${bridge}</script><script>${stickerBridge}</script>${replay}</body>`);
  registerPackagingPreviewBundle(input.config, input.resourceUrl);
  return html;
}
