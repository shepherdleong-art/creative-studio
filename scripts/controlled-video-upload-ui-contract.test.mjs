import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (file) => fs.readFileSync(file, 'utf8');
const batch = read('components/batch-production/BatchPreparationPanel.tsx');
const batchStep = read('components/batch-production/BatchStepMaterials.tsx');
const reviewPool = read('components/batch-production/review/BatchReviewPoolDock.tsx');
const mixcut = read('components/mixcut/MixcutPanel.tsx');
const materialStep = read('components/mixcut/MaterialStep.tsx');
const uploadUi = read('components/team/ControlledUploads.tsx');

for (const [name, source] of [
  ['批量准备面板', batch],
  ['审片素材池', reviewPool],
  ['单条精准混剪', mixcut],
]) {
  assert.match(source, /useControlledUploads|videoUpload/, `${name}必须接入受控上传能力`);
}
assert.match(batch, /targetKind: 'batch_asset'/, '批量素材必须走 batch_asset 目标');
assert.match(reviewPool, /targetKind: 'batch_asset'[\s\S]*role: tab/, '审片素材池必须携带开场/正片角色');
assert.match(mixcut, /resourceType: 'shot_set'[\s\S]*targetKind: 'mixcut_asset'/, '混剪必须以分镜组为上传目标');
assert.match(reviewPool, /assets\/import\?projectId=/, '本地审片素材导入必须带 projectId');
assert.match(batchStep, /VIDEO_FILE_ACCEPT/, '批量素材选择框必须复用统一视频白名单');
assert.match(reviewPool, /VIDEO_FILE_ACCEPT/, '审片素材选择框必须复用统一视频白名单');
assert.match(materialStep, /MIXCUT_VIDEO_FILE_ACCEPT/, '混剪素材选择框必须复用统一视频白名单');
assert.equal((batch.match(/for \(const file of files\)/g) ?? []).length >= 1, true, '本地批量导入必须逐文件 multipart');
assert.equal((mixcut.match(/for \(const file of files\)/g) ?? []).length >= 1, true, '本地混剪导入必须逐文件 multipart');
assert.equal((reviewPool.match(/for \(const file of Array\.from\(files\)\)/g) ?? []).length, 1,
  '本地审片素材池导入必须逐文件 multipart');
assert.match(uploadUi, /请在桌面客户端中导入视频/);
assert.match(uploadUi, /一键更新/);
assert.match(uploadUi, /uploadDroppedFiles/);
assert.match(uploadUi, /processedBytes/);
assert.match(uploadUi, /data-testid="controlled-upload-summary"/,
  '受控上传必须显示整批文件汇总');
assert.match(uploadUi, /已完成 \$\{completedFiles\}\/\$\{totalFiles\} 个文件/,
  '整批汇总必须显示已完成/总文件数');
assert.match(uploadUi, /processedBytes[\s\S]*totalBytes|totalBytes[\s\S]*processedBytes/,
  '整批汇总必须同时统计已处理字节与总字节');
assert.match(uploadUi, /tnum mb-1 font-medium text-ink/,
  '整批数字与百分比必须使用等宽数字');
assert.match(uploadUi, /`tnum \$\{transfer\.state === 'failed'/,
  '逐文件进度/错误数字必须使用等宽数字');

console.log('controlled video upload UI contract passed');
