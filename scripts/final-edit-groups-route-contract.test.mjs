import assert from 'node:assert/strict';
import fs from 'node:fs';

const route = fs.readFileSync('app/api/projects/[id]/final-edit/groups/route.ts', 'utf8');
const workspace = fs.readFileSync('lib/final-edit/workspace.ts', 'utf8');
assert.match(
  workspace,
  /ORDER BY updatedAt DESC, createdAt DESC/,
  '刷新时必须优先恢复最近更新的 editing draft，不能只按创建时间',
);
assert.match(
  route,
  /getFinalEditWorkspace\(\)\.listGroups\(projectId/,
  'group 列表必须经 workspace 投影，renderRevision 等派生字段不得在路由层另写一份',
);
assert.match(route, /summaryOnly:/, 'summary=1 必须走轻摘要模式');
assert.match(route, /shotSetId:/, '按分镜组进入时必须支持只完整加载目标组');
assert.match(
  workspace,
  /fullIds\.map\(\(id\) => load\(id\)\)/,
  '仅目标组使用 workspace.load() 完整投影，历史组只返回摘要',
);
assert.match(
  workspace,
  /row\.status === 'editing' \|\| row\.status === 'ready' \|\| row\.status === 'partial'/,
  '目标分镜组必须保留最近可预览状态',
);
assert.match(workspace, /target\.find\(isFinalEditPreparePending\)/, '目标分镜组还必须提供可接续的准备任务');

const jobRoute = fs.readFileSync('app/api/final-edit-jobs/[id]/route.ts', 'utf8');
assert.match(jobRoute, /renderRevision/, '单 job API 必须返回 renderRevision 双 revision 标量');
assert.match(jobRoute, /parseRenderRevisionFromSnapshot/, '单 job API 必须复用统一的快照解析，不得内联第二份解析逻辑');
assert.match(jobRoute, /delete publicRow\.inputSnapshotJson/, '单 job API 不得把整个 inputSnapshotJson 返给前端');

const mixcutPanel = fs.readFileSync('components/mixcut/MixcutPanel.tsx', 'utf8');
assert.match(mixcutPanel, /groups\?shotSetId=/, '进入混剪目标组时必须请求轻量分组列表');
assert.match(mixcutPanel, /final-edit-groups\/\$\{encodeURIComponent\(requested\.groupId\)\}/,
  '点历史会话时必须按 groupId 懒加载完整组详情');
assert.match(mixcutPanel, /mergeGroupList\(fullGroups, groupsResult\.summaries\)/,
  '完整目标组必须覆盖同 id 摘要，其余历史组保留摘要');
assert.match(mixcutPanel, /selectedGroup \?\? currentGroups\.find\(isFinalEditPreparePending\)/,
  '用户没有明确打开历史组时，应接续正在准备的组');

console.log('final-edit groups route contract tests passed');
