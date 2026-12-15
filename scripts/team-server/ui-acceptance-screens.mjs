/**
 * 按屏组织的界面尺寸验收清单（第 04 号票）。
 *
 * ===========================================================================
 * 后续 UI 票怎么往里加自己那一屏的检查（05–14 都看这里）
 * ===========================================================================
 *
 * 一条命令：
 *   node scripts/team-server/acceptance.mjs --level ui
 *   （等价的直接跑法：node scripts/ui-acceptance.playwright.test.mjs）
 *
 * 这是「一屏 = 一个对象」的清单。加一屏只需要两步，都在本文件里：
 *
 * 1) 在 `SCREENS` 里加/改一条记录：
 *
 *    {
 *      id: 'project-video',                       // 唯一、稳定；出现在报告与证据文件名里
 *      title: '项目工作台 · 第 4 步 视频生成',      // 报告里给人看的名字
 *      owner: 'ui-08',                            // 哪张票负责这一屏（改坏了找谁）
 *      audience: 'employee',                      // 'employee' | 'admin'，决定用哪个账号登录
 *      href: ({ project }) => `/projects/${project.id}?tab=video`,
 *      ready: async (page) => {                   // 必须等到「这一屏真的画出来了」再量
 *        await page.getByLabel('选择分镜组', { exact: true }).waitFor({ timeout: 60_000 });
 *      },
 *      actions: [                                 // 可选：每弹窗都量，就把「怎么打开它」写在这里
 *        async (page) => {
 *          await page.getByRole('button', { name: '项目信息', exact: true }).first().click();
 *          await page.getByRole('dialog').first().waitFor({ timeout: 30_000 });
 *        },
 *      ],
 *      checks: ALL_CHECKS,                        // 想只量某项就写 ['horizontalScroll']
 *      // 当前已知问题（例如 ui-09 修好前混剪页横向溢出）：
 *      // knownFailure: 'ui-09',
 *      // knownFailureChecks: ['horizontalScroll'],
 *      // knownFailureReason: '混剪工作台宽 min(1440px, 100vw-48px) 无视口居中，1536 宽多出 61px',
 *    }
 *
 * 2) 这一屏需要的数据如果基础夹具没有（分镜组、视频、混剪批次……），
 *    在 `FIXTURE_HOOKS` 里加一个钩子（见下方说明），并在屏幕上写 `skipUnless: '你的钩子 id'`。
 *
 * 判定规则（改成 Playwright 断言的是原型三个脚本的意图，阈值不放宽）：
 *   - horizontalScroll      整页 scrollWidth > 视口宽 + 1px 即失败；
 *   - clippedControls       按钮/标签/输入框被祖先或视口横向切掉一截即失败
 *                           （被 auto/scroll 祖先包住的、用户能滚到的，不算切掉）；
 *   - hiddenOverflowContent 能横向滚动但滚动条不可见、内容比可视区宽 = 内容被藏起来，失败；
 *   - mediaFrames           `<video>` / 带 data-output-preset、data-preset、data-media-frame 的画面
 *                           必须比例对（±2%）、宽 ≥ 100px、不越出窗口。
 *
 * 加屏守则（别学坏）：
 *   - `ready` 里必须有一个「这一屏特有」的可断言落点（标题/行/按钮），不要用 sleep 顶替。
 *   - 不要为了让检查通过去改界面 —— 界面归对应 UI 票，本清单只负责量出来。
 *   - 已知问题只能用 `knownFailure: '<票号>'` 标记；对应票修好后必须删掉标记让它变回硬失败。
 */

import assert from 'node:assert/strict';
import { CHECK_KEYS } from './ui-acceptance-checks.mjs';

export const ALL_CHECKS = [...CHECK_KEYS];

function makeCanvasTasks(canvasId, nodeId, count) {
  return Array.from({ length: count }, (_, index) => {
    const number = index + 1;
    const failed = number % 3 === 0;
    return {
      id: `mock-task-${number}`,
      runId: `mock-run-${number}`,
      canvasId,
      canvasName: '画布编辑器任务验收',
      nodeId,
      mediaKind: number % 2 === 0 ? 'video' : 'image',
      phase: failed ? 'failed' : 'succeeded',
      submissionState: 'accepted',
      slotHeld: false,
      outputAssetId: null,
      errorCode: failed ? 'mock_failure' : null,
      errorMessage: failed
        ? '上游返回失败：参考图处理超时，请检查尺寸、格式与网络后重试。\n第二行保留换行，用来确认长错误可读。'
        : null,
      cancelRequestedAt: null,
      variantIndex: 0,
      createdAt: new Date(Date.UTC(2026, 11, 15, 8, 0, number)).toISOString(),
      updatedAt: new Date(Date.UTC(2026, 11, 15, 8, 1, number)).toISOString(),
    };
  });
}

async function waitForCanvasTaskRows(page, count) {
  await page.waitForFunction((expected) => (
    document.querySelectorAll('[data-testid="task-drawer"] .sc-canvas-task-row').length === expected
  ), count, { timeout: 15_000 });
}

async function installCanvasTaskMock(page, fixture) {
  const state = {
    requests: 0,
    rows: makeCanvasTasks(fixture.canvasId, fixture.nodeId, 2),
  };
  await page.route('**/api/canvas/tasks*', async (route) => {
    state.requests += 1;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ tasks: state.rows }),
    });
  });
  await page.getByTestId('toggle-tasks').click();
  await page.getByTestId('task-drawer').waitFor();
  await waitForCanvasTaskRows(page, 2);
  page.__canvasTaskMock = state;
  return state;
}

async function readCanvasEditorLayout(page) {
  return page.evaluate(() => {
    const rect = (element) => {
      if (!(element instanceof Element)) return null;
      const box = element.getBoundingClientRect();
      return { top: box.top, bottom: box.bottom, left: box.left, right: box.right, width: box.width, height: box.height };
    };
    const editor = document.querySelector('[data-testid="canvas-editor"]');
    const drawer = document.querySelector('[data-testid="task-drawer"]');
    const scrollingElement = document.scrollingElement;
    return {
      page: {
        clientHeight: scrollingElement?.clientHeight ?? 0,
        scrollHeight: scrollingElement?.scrollHeight ?? 0,
        clientWidth: scrollingElement?.clientWidth ?? 0,
        scrollWidth: scrollingElement?.scrollWidth ?? 0,
        scrollTop: scrollingElement?.scrollTop ?? 0,
      },
      toolbar: rect(editor?.querySelector('.sc-canvas-toolbar')),
      editor: rect(editor),
      surface: rect(document.querySelector('[data-testid="canvas-surface"]')),
      drawer: rect(drawer),
      drawerScrollTop: drawer?.scrollTop ?? 0,
      drawerScrollHeight: drawer?.scrollHeight ?? 0,
      drawerClientHeight: drawer?.clientHeight ?? 0,
    };
  });
}

function assertCanvasEditorLayout(layout, label) {
  assert.ok(layout.page.scrollHeight <= layout.page.clientHeight + 1,
    `${label} 整页不得纵向溢出：${JSON.stringify(layout.page)}`);
  assert.ok(layout.page.scrollWidth <= layout.page.clientWidth + 1,
    `${label} 整页不得横向溢出：scrollWidth=${layout.page.scrollWidth} clientWidth=${layout.page.clientWidth}`);
  assert.equal(layout.page.scrollTop, 0, `${label} 整页应保持顶部`);
  assert.ok(layout.toolbar?.top >= -1 && layout.toolbar?.bottom <= layout.page.clientHeight + 1,
    `${label} 工具栏必须在窗口内`);
  assert.ok(layout.editor?.bottom <= layout.page.clientHeight + 1,
    `${label} 编辑器底边必须在窗口内`);
  assert.ok(layout.drawer?.bottom <= layout.page.clientHeight + 1,
    `${label} 任务面板底边必须在窗口内`);
}

async function readCanvasViewport(page) {
  const style = await page.locator('.react-flow__viewport').getAttribute('style');
  assert.ok(style, '找不到 React Flow 视口样式');
  const match = style.match(/translate\(([-+\d.]+)px,\s*([-+\d.]+)px\)\s*scale\(([-+\d.]+)\)/);
  assert.ok(match, `无法解析视口变换：${style}`);
  return { x: Number(match[1]), y: Number(match[2]), zoom: Number(match[3]) };
}

function assertCanvasViewportClose(actual, expected, message) {
  assert.ok(Math.abs(actual.x - expected.x) < 1, `${message} x=${actual.x} expected=${expected.x}`);
  assert.ok(Math.abs(actual.y - expected.y) < 1, `${message} y=${actual.y} expected=${expected.y}`);
  assert.ok(Math.abs(actual.zoom - expected.zoom) < 0.01, `${message} zoom=${actual.zoom} expected=${expected.zoom}`);
}

async function findCanvasBlankPoint(page) {
  return page.evaluate(() => {
    const surface = document.querySelector('[data-testid="canvas-surface"]');
    if (!(surface instanceof HTMLElement)) throw new Error('找不到画布区域');
    const box = surface.getBoundingClientRect();
    for (const fractionY of [0.25, 0.35, 0.45, 0.55, 0.65, 0.75, 0.85]) {
      for (const fractionX of [0.08, 0.16, 0.24, 0.32, 0.4, 0.5, 0.6, 0.7]) {
        const x = box.left + box.width * fractionX;
        const y = box.top + box.height * fractionY;
        const element = document.elementFromPoint(x, y);
        if (!(element instanceof Element) || !element.closest('[data-testid="canvas-surface"]')) continue;
        if (element.closest('.react-flow__node, .react-flow__edge, .react-flow__minimap, .react-flow__controls,'
          + ' .react-flow__panel, [data-testid="task-drawer"], [role="dialog"], button, a, input, textarea, select')) {
          continue;
        }
        return { x, y };
      }
    }
    throw new Error('找不到无遮挡的画布空白点');
  });
}

async function taskRowTop(page, taskId) {
  return page.evaluate((id) => {
    const row = document.querySelector(`[data-testid="task-${id}"]`)?.closest('.sc-canvas-task-row');
    return row ? row.getBoundingClientRect().top : null;
  }, taskId);
}

async function visibleCanvasTasks(page) {
  return page.evaluate(() => {
    const drawer = document.querySelector('[data-testid="task-drawer"]');
    if (!(drawer instanceof HTMLElement)) return [];
    const drawerBox = drawer.getBoundingClientRect();
    return [...drawer.querySelectorAll('.sc-canvas-task-row')]
      .map((row) => {
        const box = row.getBoundingClientRect();
        const button = row.querySelector('[data-testid^="task-mock-task-"]');
        return {
          id: button?.getAttribute('data-testid')?.replace(/^task-/, '') ?? '',
          top: box.top,
          visible: box.top >= drawerBox.top && box.bottom <= drawerBox.bottom,
        };
      })
      .filter((row) => row.visible && row.id);
  });
}

async function waitForTaskRequest(state, previous) {
  const deadline = Date.now() + 6_000;
  while (Date.now() < deadline) {
    if (state.requests > previous) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail('等待任务轮询超时');
}


/** 场景、分镜和混剪使用共用空状态。 */
const emptyStepReady = async (page) => {
  await page.getByTestId('page-toolbar').first().waitFor({ timeout: 60_000 });
  await page.getByRole('tab', { name: '场景图', exact: true }).waitFor({ timeout: 60_000 });
  await page.getByTestId('step-empty').first().waitFor({ timeout: 60_000 });
};

const base = (id, title, owner, extra) => ({
  id,
  title,
  owner,
  audience: 'employee',
  checks: ALL_CHECKS,
  // 量哪一块：'page'（默认，跳过共享外壳）/ 'shell'（只量外壳）/ 'all'（全量）。
  // 外壳单独成屏，所以普通屏默认跳过外壳 —— 否则侧栏一坏，27 屏同时红，
  // 就看不出「这一屏自己」的问题了。
  scope: 'page',
  ...extra,
});

// 09 号票：混剪页宽度已改成「团队版占满侧栏右侧内容区」，横向溢出与顶栏按钮被切
// 两项都真修好了 —— knownFailure 标记已删除，现在必须硬通过（再挂标记会触发
// known-failure-not-reproduced 让整轮失败）。

/**
 * 一屏一个对象。改这一屏的选择器/等待点 = 改这一屏的「怎么算画出来了」，
 * 不是放宽断言；尺寸判定本身在 ui-acceptance-checks.mjs，不要在这里写阈值。
 */
export const SCREENS = [
  // ---------- 员工侧 ----------
  // 06 号票：员工首页改版后标题是「问候语」，不再有「让今天的灵感，成为作品。」。
  // ready 等的是这一屏特有的落点：工具栏标题条 + 「接着做」里的项目卡片/空状态。
  base('home', '首页 · 工作台（员工）', 'ui-06', {
    href: () => '/',
    ready: async (page) => {
      await page.locator('[data-testid="page-toolbar"]').first().waitFor({ timeout: 60_000 });
      await page.getByTestId('workbench-production-line').first().waitFor({ timeout: 60_000 });
      // 「接着做」区块必须先画出来：有项目就是卡片，没项目就是空状态。
      await page.getByRole('link', { name: '新建项目', exact: true }).first().waitFor({ timeout: 60_000 });
      await page.getByText('接着做', { exact: true }).first().waitFor({ timeout: 60_000 });
    },
  }),
  base('projects', '项目空间', 'ui-06', {
    href: () => '/projects',
    ready: async (page) => { await page.getByRole('heading', { name: '项目空间', exact: true }).waitFor({ timeout: 60_000 }); },
  }),
  // 06 号票：新建项目页改版后不再有 h1（标题交给工具栏），ready 等生产身份表单的
  // 首个字段 + 项目名预览 + 创建按钮，三者都是这一屏特有的。
  base('projects-new', '新建项目', 'ui-06', {
    href: () => '/projects/new',
    ready: async (page) => {
      await page.getByLabel('店铺', { exact: true }).waitFor({ timeout: 60_000 });
      await page.getByTestId('project-name-preview').waitFor({ timeout: 60_000 });
      await page.getByTestId('new-project-submit').waitFor({ timeout: 60_000 });
    },
  }),
  base('canvas', '创作画布列表', 'ui-14', {
    href: () => '/canvas',
    skipUnless: 'canvasList',
    ready: async (page) => {
      await page.getByRole('link', { name: '画布删除验收', exact: true }).waitFor({ timeout: 60_000 });
    },
    actions: [
      async (page, { fixture }) => {
        // 编辑器专用夹具与列表空态同时跑时，先临时软删独立画布，再量「删到空」。
        // 它会在最后一个动作里恢复，编辑器屏幕随后使用同一个隔离对象。
        if (!fixture.canvasEditorTasks) return;
        await fixture.api.json(
          fixture.employeeSession,
          `/api/canvas/${fixture.canvasEditorTasks.canvasId}`,
          'DELETE',
        );
        await page.reload();
        await page.getByRole('link', { name: '画布删除验收', exact: true }).waitFor({ timeout: 60_000 });
      },
      async (page) => {
        await page.getByRole('button', { name: '删除画布 画布删除验收' }).click();
        await page.getByRole('dialog', { name: '删除画布' }).waitFor();
      },
      async (page) => {
        await page.getByRole('button', { name: '取消', exact: true }).click();
        await page.getByRole('button', { name: '表格', exact: true }).click();
        await page.getByRole('row').filter({ hasText: '画布删除验收' })
          .getByRole('button', { name: '删除画布 画布删除验收' }).click();
        await page.getByRole('dialog', { name: '删除画布' }).waitFor();
      },
      async (page, { fixture }) => {
        await page.getByRole('button', { name: '确认删除', exact: true }).click();
        await page.getByText('还没有画布', { exact: true }).waitFor();
        await fixture.api.json(fixture.employeeSession, '/api/team/recycle-bin/restore', 'POST', {
          resourceType: 'canvas', resourceId: fixture.canvasListItem.id,
        });
        if (fixture.canvasEditorTasks) {
          await fixture.api.json(fixture.employeeSession, '/api/team/recycle-bin/restore', 'POST', {
            resourceType: 'canvas', resourceId: fixture.canvasEditorTasks.canvasId,
          });
        }
      },
    ],
  }),
  base('canvas-editor-tasks', '创作画布编辑器 · 任务面板滚动隔离', 'bug-canvas-task-scroll', {
    href: ({ canvasEditorTasks }) => `/canvas/${canvasEditorTasks.canvasId}`,
    skipUnless: 'canvasEditorTasks',
    ready: async page => {
      await page.locator('aside[data-testid="workspace-sidebar"]').waitFor({ timeout: 60_000 });
      await page.getByTestId('canvas-editor').waitFor({ timeout: 60_000 });
      await page.locator('[data-testid="canvas-name"]').waitFor({ timeout: 60_000 });
      await page.locator('.react-flow__node[data-id="ui-canvas-editor-task-node"]').waitFor({ timeout: 60_000 });
    },
    actions: [
      async (page, { fixture }) => {
        const state = await installCanvasTaskMock(page, fixture.canvasEditorTasks);
        const short = await readCanvasEditorLayout(page);
        assertCanvasEditorLayout(short, '团队版短列表');
        assert.ok(short.drawerScrollHeight <= short.drawerClientHeight + 1, '短列表任务面板不应出现滚动');

        state.rows = makeCanvasTasks(fixture.canvasEditorTasks.canvasId, fixture.canvasEditorTasks.nodeId, 50);
        await waitForCanvasTaskRows(page, 50);
        const long = await readCanvasEditorLayout(page);
        assertCanvasEditorLayout(long, '团队版长列表');
        assert.ok(long.drawerScrollHeight > long.drawerClientHeight, '长列表必须由任务面板内部滚动');
        assert.ok(Math.abs(long.toolbar.top - short.toolbar.top) <= 1, '2 条变 50 条不得移动团队版工具栏');
        assert.ok(Math.abs(long.surface.height - short.surface.height) <= 1, '2 条变 50 条不得改变团队版画布高度');

        const drawer = await page.getByTestId('task-drawer').boundingBox();
        assert.ok(drawer, '找不到团队版任务面板');
        await page.mouse.move(drawer.x + drawer.width / 2, drawer.y + drawer.height / 2);
        for (let attempt = 0; attempt < 20; attempt += 1) {
          await page.mouse.wheel(0, 700);
          await page.waitForTimeout(40);
        }
        assert.equal(await page.getByTestId('task-logs-mock-task-50').isVisible(), true,
          '团队版最后一条「查看日志」必须可见');
        const bottom = await readCanvasEditorLayout(page);
        assert.equal(bottom.page.scrollTop, 0, '团队版任务列表到底不得带动整页');
      },
      async (page, { theme, viewport }) => {
        const browserName = page.context().browser()?.browserType().name();
        if (browserName !== 'chromium' || theme !== 'light' || viewport.label !== '1280x720') return;
        const state = page.__canvasTaskMock;
        assert.ok(state, '找不到任务模拟状态');
        const drawer = await page.getByTestId('task-drawer').boundingBox();
        assert.ok(drawer, '找不到团队版任务面板');
        await page.mouse.move(drawer.x + drawer.width / 2, drawer.y + drawer.height / 2);
        for (let attempt = 0; attempt < 5; attempt += 1) {
          await page.mouse.wheel(0, -700);
          await page.waitForTimeout(40);
        }
        const readingRows = await visibleCanvasTasks(page);
        assert.ok(readingRows.length >= 4, '团队版中段应有多条可读任务');
        const readingTask = readingRows[Math.max(0, readingRows.length - 2)];
        const readingTop = await taskRowTop(page, readingTask.id);

        const beforePan = await readCanvasViewport(page);
        const beforeLayout = await readCanvasEditorLayout(page);
        const blank = await findCanvasBlankPoint(page);
        await page.mouse.move(blank.x, blank.y);
        await page.mouse.down({ button: 'middle' });
        await page.mouse.move(blank.x + 140, blank.y + 90, { steps: 10 });
        await page.mouse.up({ button: 'middle' });
        await page.waitForTimeout(250);
        const afterPan = await readCanvasViewport(page);
        const afterLayout = await readCanvasEditorLayout(page);
        assert.ok(afterPan.x - beforePan.x > 20 && afterPan.y - beforePan.y > 20,
          `团队版中键斜拖应平移：before=${JSON.stringify(beforePan)} after=${JSON.stringify(afterPan)}`);
        assert.ok(Math.abs(afterPan.zoom - beforePan.zoom) < 0.01, '团队版中键平移不得改变缩放');
        assert.equal(afterLayout.page.scrollTop, 0, '团队版中键平移不得滚动整页');
        assert.ok(Math.abs(afterLayout.drawerScrollTop - beforeLayout.drawerScrollTop) <= 1,
          '团队版中键平移不得滚动任务面板');
        assert.ok(Math.abs(afterLayout.toolbar.top - beforeLayout.toolbar.top) <= 1,
          '团队版中键平移不得移动工具栏');
        await page.mouse.move(blank.x + 280, blank.y + 180);
        await page.waitForTimeout(250);
        assertCanvasViewportClose(await readCanvasViewport(page), afterPan, '团队版松开中键后不得残留拖动');

        const sameListRequests = state.requests;
        state.rows = state.rows.map((task) => ({ ...task }));
        await waitForTaskRequest(state, sameListRequests);
        await page.waitForTimeout(120);
        const sameListLayout = await readCanvasEditorLayout(page);
        assert.ok(Math.abs(sameListLayout.drawerScrollTop - afterLayout.drawerScrollTop) <= 1,
          '团队版同批任务轮询不得重置阅读位置');
        assert.ok(Math.abs((await taskRowTop(page, readingTask.id)) - readingTop) <= 1,
          '团队版同批任务轮询不得移动阅读任务');

        const insertRequests = state.requests;
        const topBeforeInsert = await taskRowTop(page, readingTask.id);
        state.rows = [{
          ...makeCanvasTasks(state.rows[0].canvasId, state.rows[0].nodeId, 1)[0],
          id: 'mock-task-new',
          runId: 'mock-run-new',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }, ...state.rows.slice(0, -1)];
        await waitForTaskRequest(state, insertRequests);
        await page.waitForSelector('[data-testid="task-mock-task-new"]');
        await page.waitForTimeout(120);
        const topAfterInsert = await taskRowTop(page, readingTask.id);
        assert.ok(topAfterInsert !== null, '团队版顶部插入后阅读任务仍应存在');
        assert.ok(Math.abs(topAfterInsert - topBeforeInsert) <= 2,
          `团队版顶部插入应保持阅读位置：before=${topBeforeInsert} after=${topAfterInsert}`);

        // 手势已断言完毕，反向平移回接近初始视口。React Flow 的 overflow:hidden
        // 是画布裁切语义；若停在节点越出视口的位置，静态尺寸检查会把它误报成隐藏内容。
        const restorePoint = await findCanvasBlankPoint(page);
        await page.mouse.move(restorePoint.x, restorePoint.y);
        await page.mouse.down({ button: 'middle' });
        await page.mouse.move(restorePoint.x - 140, restorePoint.y - 90, { steps: 10 });
        await page.mouse.up({ button: 'middle' });
        await page.waitForTimeout(250);
        const restoredViewport = await readCanvasViewport(page);
        assert.ok(Math.abs(restoredViewport.x - beforePan.x) < 2
          && Math.abs(restoredViewport.y - beforePan.y) < 2,
          `团队版手势结束后应回到原视口：before=${JSON.stringify(beforePan)} restored=${JSON.stringify(restoredViewport)}`);
      },
    ],
  }),
  // 06 号票：员工任务页接服务端分页后，数据由 taskHistory 钩子造（含员工自己的统一任务）。
  base('tasks-employee', '我的任务（分页与详情）', '06', {
    href: () => '/team/tasks',
    skipUnless: 'taskHistory',
    // 12 号票改版：员工页标题改由外壳工具栏按路径解析成「我的任务」，页面里不再有自己的 <h1>。
    ready: async (page) => {
      await page.getByTestId('page-toolbar-title').first().waitFor({ timeout: 60_000 });
      await page.getByRole('region', { name: '筛选' }).waitFor({ timeout: 60_000 });
      await page.getByLabel('查找任务', { exact: true }).waitFor({ timeout: 60_000 });
      await page.getByTestId('task-row').first().waitFor({ timeout: 60_000 });
      await page.getByTestId('pagination').first().waitFor({ timeout: 60_000 });
      await page.getByText('读取团队任务…', { exact: true }).waitFor({ state: 'detached', timeout: 60_000 }).catch(() => undefined);
    },
    actions: [async (page) => {
      // 员工打开自己的任务详情（含超长项目名换行）。
      await page.getByTestId('task-row').first().click();
      await page.getByTestId('task-detail-content').waitFor({ timeout: 30_000 });
    }],
  }),
  base('downloads', '下载与交付', 'ui-14', {
    href: () => '/team/downloads',
    ready: async (page) => { await page.getByTestId('page-toolbar-title').first().waitFor({ timeout: 60_000 }); },
  }),
  base('errors', '出错的任务', 'ui-14', {
    href: () => '/team/errors',
    ready: async (page) => {
      // 首帧外壳标题与页面标题会短暂并存，等页面自己的工具栏接管后再判定就绪。
      await page.locator('[data-testid="page-toolbar"]:not([data-toolbar-mode="shell"])')
        .getByTestId('page-toolbar-title')
        .waitFor({ timeout: 60_000 });
    },
  }),
  // 05 号票：用量页改成「额度卡 → 账期与筛选 → 图表 → 成员统计 → 明细页签」，
  // 明细默认「制作任务」页签。ready 必须等明细真的画出来（数据由 usageLedger 造多页记录）。
  base('usage-employee', '我的用量', 'ui-14', {
    href: () => '/usage',
    skipUnless: 'usageLedger',
    ready: async (page) => {
      await page.getByRole('heading', { name: '我的用量', exact: true }).waitFor({ timeout: 60_000 });
      await page.getByRole('tab', { name: '制作任务', exact: true }).waitFor({ timeout: 60_000 });
      await page.getByTestId('usage-task-row').first().waitFor({ timeout: 60_000 });
      await page.getByTestId('pagination').first().waitFor({ timeout: 60_000 });
    },
    actions: [async (page) => {
      // 员工也能打开制作任务详情（员工视图不含通道明细）。
      await page.getByTestId('usage-task-row').first().getByTestId('usage-detail-open').click();
      await page.getByRole('dialog').first().waitFor({ timeout: 30_000 });
    }],
  }),
  base('recycle-bin', '回收站', 'ui-14', {
    href: () => '/team/recycle-bin',
    ready: async (page) => { await page.getByRole('heading', { name: '回收站', exact: true }).waitFor({ timeout: 60_000 }); },
  }),
  base('account', '修改密码', 'ui-14', {
    href: () => '/team/account',
    ready: async (page) => { await page.getByRole('heading', { name: /设置新密码|修改密码/ }).first().waitFor({ timeout: 60_000 }); },
  }),

base('workspace-sidebar', '左侧分组侧栏 + 头像菜单', 'ui-05', {
    href: () => '/',
    ready: async (page) => { await page.getByTestId('workspace-sidebar').waitFor({ timeout: 60_000 }); },
    // 这一屏就是外壳本身：只量外壳子树。
    scope: 'shell',
    actions: [async (page) => {
      // 头像菜单是这一屏的第二个状态：展开后同样要量。
      await page.locator("[class*='wsUser']").first().click();
      await page.locator("[class*='wsMenu']").first().waitFor({ timeout: 30_000 });
    }],
  }),

  // 15 号票：窄窗口（<1280）收法。用户在三种候选里选了「图标窄条 + 悬停浮出名称」
  // （= 规格原文写法），另外两套与 `?narrow=` 试用开关已删除，所以这里只剩一屏。
  // 宽窗口下侧栏不收起，ready 只断言「这一屏真的画出来了」，收法是否生效按窗口宽度分别验证。
  base('narrow-icon-rail', '窄窗口收法 · 图标窄条 + 悬停浮出名称', 'ui-15', {
    href: () => '/',
    ready: async (page) => {
      await page.getByTestId('workspace-sidebar').waitFor({ timeout: 60_000 });
      // Playwright 的指针默认停在 (0,0)，那正是侧栏顶部：悬停会让浮层冒出来，
      // 收起态的截图就拍花了。量之前先把指针挪到内容区中间。
      const size = page.viewportSize();
      if (size) await page.mouse.move(Math.round(size.width * 0.7), Math.round(size.height * 0.6));
      // 收法必须真的落到 DOM 上（窄窗口下才有这个属性）。
      const applied = await page.getByTestId('workspace-sidebar').getAttribute('data-narrow');
      const narrow = await page.evaluate(() => window.matchMedia('(max-width: 1279px)').matches);
      if (narrow && applied !== 'rail') throw new Error(`窄窗口下侧栏应收成图标条，实际 ${applied ?? '（未设置）'}`);
      if (!narrow && applied !== null) throw new Error(`宽窗口下侧栏不该收起，实际 ${applied}`);
    },
    actions: [async (page) => {
      const narrow = await page.evaluate(() => window.matchMedia('(max-width: 1279px)').matches);
      if (!narrow) return;
      // 收起态截图在上一步拍过；这里拍「悬停某行 → 浮出名称」的那一面
      // （验收硬要求：窄条下悬停显示名称）。
      await page.getByTestId('workspace-nav-item').first().hover();
      await page.getByTestId('workspace-nav-flyout').first().waitFor({ timeout: 15_000 });
    }],
  }),

  // ---------- 项目工作台五步 ----------
  // 第 1/2 步（07 号票）：对照视图要求原图与结果**真的并排**，所以既量尺寸，
  // 也断言「这一屏的关键控件画出来了」。控件断言放在 ready / actions 里，
  // 尺寸判定仍旧只用 ui-acceptance-checks.mjs 的阈值。
  base('project-scene', '项目工作台 · 第 1 步 新场景图', 'ui-07', {
    href: ({ project }) => `/projects/${project.id}?tab=scene`,
    skipUnless: 'workbenchAssets',
    ready: async (page) => {
      await page.getByTestId('workbench-scene').waitFor({ timeout: 60_000 });
      // 工具栏：返回 + 项目名 + 五步分段按钮 + 项目信息 + 导出项目包
      await page.getByTestId('page-toolbar').first().waitFor({ timeout: 60_000 });
      await page.getByRole('tab', { name: '场景图', exact: true }).waitFor({ timeout: 60_000 });
      await page.getByRole('button', { name: '项目信息', exact: true }).first().waitFor({ timeout: 30_000 });
      await page.getByRole('link', { name: /导出项目包/ }).first().waitFor({ timeout: 30_000 });
      // 默认就是对照视图：原图与结果并排两张
      await page.getByAltText('原始场景图', { exact: true }).first().waitFor({ timeout: 30_000 });
      // 右栏必须有「生成 N 张」按钮，且不能出现并发设置
      await page.getByRole('button', { name: /^生成 \d+ 张$/ }).first().waitFor({ timeout: 30_000 });
      if (await page.getByText('并发', { exact: false }).count() > 0) {
        throw new Error('第 1 步右栏不该再有并发设置');
      }
      const gap = await page.getByRole('group', { name: '候选操作' }).evaluate((actions) => {
        const center = actions.closest('section');
        return center.getBoundingClientRect().bottom - actions.parentElement.getBoundingClientRect().bottom;
      });
      if (Math.abs(gap) > 1) throw new Error(`场景图对照操作栏偏离中栏底部 ${Math.round(gap)}px`);
    },
  }),
  // 第 1 步的网格视图单独量一屏：网格是另一种排版，同样不能溢出/切控件。
  base('project-scene-grid', '项目工作台 · 第 1 步 网格视图', 'ui-07', {
    href: ({ project }) => `/projects/${project.id}?tab=scene`,
    skipUnless: 'workbenchAssets',
    ready: async (page) => {
      await page.getByTestId('workbench-scene').waitFor({ timeout: 60_000 });
      await page.getByRole('button', { name: '网格', exact: true }).click();
      await page.locator('[data-testid="workbench-scene"][data-view="grid"]').waitFor({ timeout: 30_000 });
    },
  }),
  base('project-scene-project-info-dialog', '项目工作台 · 项目信息弹窗', 'ui-07', {
    href: ({ project }) => `/projects/${project.id}?tab=scene`,
    skipUnless: 'workbenchAssets',
    ready: async (page) => { await page.getByTestId('workbench-scene').waitFor({ timeout: 60_000 }); },
    actions: [async (page) => {
      await page.getByRole('button', { name: '项目信息', exact: true }).first().click();
      await page.getByRole('dialog').first().waitFor({ timeout: 30_000 });
    }],
  }),
  base('project-scene-log-drawer', '项目工作台 · 运行日志抽屉', 'ui-07', {
    href: ({ project }) => `/projects/${project.id}?tab=scene`,
    skipUnless: 'workbenchAssets',
    ready: async (page) => { await page.getByTestId('workbench-scene').waitFor({ timeout: 60_000 }); },
    actions: [async (page) => {
      await page.getByRole('button', { name: '运行日志', exact: true }).first().click();
      await page.getByRole('dialog').first().waitFor({ timeout: 30_000 });
    }],
  }),
  base('project-storyboard', '项目工作台 · 第 2 步 分镜生成', 'ui-07', {
    href: ({ project }) => `/projects/${project.id}?tab=storyboard`,
    skipUnless: 'workbenchAssets',
    ready: async (page) => {
      await page.getByTestId('workbench-storyboard').waitFor({ timeout: 60_000 });
      // 「上传原始分镜图」是这一屏左栏独有的落点（同时用于拖入与多选）。
      await page.getByRole('button', { name: /上传原始分镜图/ }).first().waitFor({ timeout: 60_000 });
      // 默认对照：原图与结果并排（结果可能还没生成，但两个 figcaption 必须在）
      await page.getByAltText('原图', { exact: true }).first().waitFor({ timeout: 30_000 });
      await page.getByText('结果', { exact: true }).first().waitFor({ timeout: 30_000 });
      // 删除分镜组必须走确认：按钮在，点开后要有 dialog（由 actions 量）
      await page.getByRole('button', { name: '删除', exact: true }).first().waitFor({ timeout: 30_000 });
    },
  }),
  // 票 01：480 主预览上的按需原图弹窗属于轻量预览改动，单独由 01 owner 守尺寸。
  base('project-scene-light-preview-dialog', '项目工作台 · 第 1 步 按需放大', '01', {
    href: ({ project }) => `/projects/${project.id}?tab=scene`,
    skipUnless: 'workbenchAssets',
    ready: async (page) => {
      await page.getByTestId('workbench-scene').waitFor({ timeout: 60_000 });
      await page.getByRole('button', { name: '放大预览：原始场景图', exact: true }).waitFor({ timeout: 30_000 });
    },
    actions: [async (page) => {
      await page.getByRole('button', { name: '放大预览：原始场景图', exact: true }).click();
      await page.getByRole('dialog', { name: '原始场景图', exact: true }).waitFor({ timeout: 30_000 });
    }],
  }),
  base('project-storyboard-light-preview-dialog', '项目工作台 · 第 2 步 按需放大', '01', {
    href: ({ project }) => `/projects/${project.id}?tab=storyboard`,
    skipUnless: 'workbenchAssets',
    ready: async (page) => {
      await page.getByTestId('workbench-storyboard').waitFor({ timeout: 60_000 });
      await page.getByRole('button', { name: '放大预览：原图', exact: true }).waitFor({ timeout: 30_000 });
    },
    actions: [async (page) => {
      await page.getByRole('button', { name: '放大预览：原图', exact: true }).click();
      await page.getByRole('dialog', { name: '原图', exact: true }).waitFor({ timeout: 30_000 });
    }],
  }),
  // 票 01：多个版本 + 切旧版是这一屏新增的两档状态，各自单独量尺寸并截图。
  // 数据由 `workbenchAssets`（分镜组）+ `storyboardVersions`（3 个历史结果候选）提供。
  base('project-storyboard-grid', '项目工作台 · 第 2 步 全部网格（多版本）', '01', {
    href: ({ project }) => `/projects/${project.id}?tab=storyboard`,
    skipUnless: ['workbenchAssets', 'storyboardVersions'],
    ready: async (page) => {
      await page.getByTestId('workbench-storyboard').waitFor({ timeout: 60_000 });
      // 缩略图上的版本标签画出来了才切网格，避免量到还没加载完的对照视图。
      await page.getByTestId('shot-thumb-version').first().waitFor({ timeout: 60_000 });
      await page.getByRole('group', { name: '分镜视图' }).getByRole('button', { name: '全部', exact: true }).click();
      await page.locator('[data-testid="workbench-storyboard"][data-view="grid"]').waitFor({ timeout: 30_000 });
    },
  }),
  base('project-storyboard-older-version', '项目工作台 · 第 2 步 选用旧版', '01', {
    href: ({ project }) => `/projects/${project.id}?tab=storyboard`,
    skipUnless: ['workbenchAssets', 'storyboardVersions'],
    ready: async (page) => {
      await page.getByTestId('workbench-storyboard').waitFor({ timeout: 60_000 });
      const summary = page.getByTestId('shot-version-summary');
      await summary.waitFor({ timeout: 60_000 });
      // 同一进程里多内核 × 多窗口 × 双主题会顺序复用数据，选用状态可能停在上一次跑完的版本；
      // 这里通过正式 PATCH 点到旧版 V1（首尾回绕，最多点 3 次），不依赖初始状态。
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const before = (await summary.innerText()).trim();
        if (before.includes('当前使用 V1 · 共 3 版')) break;
        await page.getByRole('button', { name: '使用上一版', exact: true }).click();
        await page.waitForFunction(
          (previous) => {
            const node = document.querySelector('[data-testid="shot-version-summary"]');
            const current = (node?.textContent ?? '').trim();
            return current.length > 0 && current !== previous;
          },
          before,
          { timeout: 30_000 },
        );
      }
      await summary.filter({ hasText: '当前使用 V1 · 共 3 版' }).waitFor({ timeout: 30_000 });
      await page.getByTestId('shot-version-latest').waitFor({ timeout: 30_000 });
    },
  }),
  base('project-storyboard-new-set', '项目工作台 · 第 2 步 新建分镜组窗口', 'ui-07', {
    href: ({ project }) => `/projects/${project.id}?tab=storyboard`,
    skipUnless: 'workbenchAssets',
    ready: async (page) => { await page.getByTestId('workbench-storyboard').waitFor({ timeout: 60_000 }); },
    actions: [async (page) => {
      await page.getByRole('button', { name: /^新建分镜组$/ }).first().click();
      const dialog = page.getByRole('dialog').first();
      await dialog.waitFor({ timeout: 30_000 });
      // 全选 → 再点一次取消全选（这一屏的核心交互，窗口里必须真的能点）
      const selectAll = dialog.getByRole('button', { name: /^(全选|取消全选)$/ }).first();
      await selectAll.waitFor({ timeout: 30_000 });
      if (!/取消全选/.test(await selectAll.innerText())) {
        await selectAll.click();
        await dialog.getByRole('button', { name: '取消全选' }).waitFor({ timeout: 10_000 });
      }
      // 悬停出现「设为开场」，点一下把第二张移到第一位
      const picks = dialog.locator('[data-testid="shot-pick"][data-picked="true"]');
      if (await picks.count() > 1) {
        await dialog.locator('[data-testid="set-opening"]').first().click({ force: true });
      }
    }],
  }),
  base('project-storyboard-delete-dialog', '项目工作台 · 第 2 步 删除分镜组确认', 'ui-07', {
    href: ({ project }) => `/projects/${project.id}?tab=storyboard`,
    skipUnless: 'workbenchAssets',
    ready: async (page) => { await page.getByTestId('workbench-storyboard').waitFor({ timeout: 60_000 }); },
    actions: [async (page) => {
      await page.getByRole('button', { name: '删除', exact: true }).first().click();
      const dialog = page.getByRole('dialog', { name: '删除这个分镜组？' });
      await dialog.waitFor({ timeout: 30_000 });
      await dialog.getByRole('button', { name: '取消', exact: true }).click();
      await dialog.waitFor({ state: 'detached', timeout: 10_000 });
    }],
  }),
  // 新项目每一步都有空状态（07 号票）：用空项目夹具，断言空状态真的画出来。
  // Lead 合并 04 与 07 时的裁定：07 原本给第 4/5 步写 `checks: []`（理由是不重复量
  // project-video / mixcut 已经在量的同一页）。但「一屏零检查」等于没量，且 04 的
  // 清单自检要求每屏默认跑满四项。改为：这两屏照常量四项，但 **owner 指向该步的归属票**
  // （第 4 步 ui-08、第 5 步 ui-09）——溢出归谁负责由 owner 表达，而不是靠不量来回避。
  ...['scene', 'storyboard', 'final-edit'].map((step) => base(
    `project-empty-${step}`,
    `项目工作台 · 新项目空状态（${step}）`,
    step === 'final-edit' ? 'ui-09' : 'ui-07',
    {
      href: ({ emptyProject }) => `/projects/${emptyProject.id}?tab=${step}`,
      skipUnless: 'emptyProject',
      ready: emptyStepReady,
    },
  )),
  base('project-empty-script', '项目工作台 · 新项目直接写脚本', 'ui-08', {
    href: ({ emptyProject }) => `/projects/${emptyProject.id}?tab=script`,
    skipUnless: 'emptyProject',
    ready: async (page) => {
      await page.getByTestId('script-studio-upload-dropzone').waitFor({ timeout: 60_000 });
      if (await page.getByTestId('step-empty').count()) throw new Error('空项目应能直接上传详情页');
    },
  }),
  base('project-empty-video', '项目工作台 · 新项目视频入口', 'ui-08', {
    href: ({ emptyProject }) => `/projects/${emptyProject.id}?tab=video`,
    skipUnless: 'emptyProject',
    ready: async (page) => {
      await page.getByText('还没有可用于生成视频的分镜组', { exact: true }).waitFor({ timeout: 60_000 });
      await page.getByRole('button', { name: '去第 2 步建分镜组', exact: true }).waitFor({ timeout: 30_000 });
      await page.getByRole('button', { name: '使用自由素材工位直接传图', exact: true }).waitFor({ timeout: 30_000 });
    },
  }),

  // 第 3 步（08 号票）：三页表单 + 卖点库 + 爆文模板。空项目夹具下也有这一屏，
  // 所以 ready 只等「这一屏真的画出来」的落点：标题、三步切换、提供素材的重心上传区。
  base('project-script', '项目工作台 · 第 3 步 脚本生成', 'ui-08', {
    href: ({ project }) => `/projects/${project.id}?tab=script`,
    ready: async (page) => {
      await page.getByRole('heading', { name: '详情页智能脚本生成', exact: true }).waitFor({ timeout: 60_000 });
      // 第 1 页的素材投放区（data-testid 由面板自己给，是这一屏独有的落点）。
      await page.getByTestId('script-studio-upload-dropzone').waitFor({ timeout: 30_000 });
      // 生产模式与目标时长：字数/时长提示就挂在这套参数旁边。
      await page.getByLabel('生产模式', { exact: true }).waitFor({ timeout: 30_000 });
    },
  }),
  // 等自动选组后的三栏工作台，避免测量分镜组仍在加载时的界面。
  base('project-video', '项目工作台 · 第 4 步 视频生成', 'ui-08', {
    href: ({ project }) => `/projects/${project.id}?tab=video`,
    skipUnless: 'workbenchAssets',
    ready: async (page) => {
      const setSelect = page.getByLabel('选择分镜组', { exact: true });
      await setSelect.waitFor({ timeout: 60_000 });
      await page.getByRole('button', { name: /^批量配置并生成（\d+）$/ }).waitFor({ timeout: 60_000 });
      const selected = await setSelect.locator('option:checked').textContent();
      if (!selected?.includes('验收分镜组')) throw new Error(`没有自动选中验收分镜组，当前选项：${selected}`);
      await page.getByRole('button', { name: /^分镜 1$/ }).waitFor({ timeout: 30_000 });
      const gap = await page.locator('.video-workspace-prototype').evaluate((workspace) => {
        const main = workspace.closest('main');
        const contentRight = main.getBoundingClientRect().right - parseFloat(getComputedStyle(main).paddingRight);
        return contentRight - workspace.getBoundingClientRect().right;
      });
      if (Math.abs(gap) > 1) throw new Error(`视频工作区右侧与内容边界相差 ${Math.round(gap)}px`);
    },
    actions: [
      async (page) => {
        const workspace = page.locator('.video-workspace-prototype');
        const before = await workspace.boundingBox();
        while (await page.locator('.video-motion-card').count() < 10) {
          await page.getByRole('button', { name: '添加描述', exact: true }).click();
        }
        await page.locator('.video-motion-card').last().scrollIntoViewIfNeeded();
        const after = await workspace.boundingBox();
        if (Math.abs(before.height - after.height) > 1) throw new Error('增加描述撑高了整个视频工作区');
        const size = page.viewportSize();
        for (const selector of ['.video-add-action', '.video-create-action']) {
          const box = await page.locator(selector).boundingBox();
          if (box.y < 0 || box.y + box.height > size.height + 1) throw new Error('多描述时添加或生成按钮超出窗口');
        }
        if (!await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight + 1)) throw new Error('多条描述导致整页出现纵向滚动');
      },
      // 批量配置窗口：统一供应商 / 统一秒数在顶部，且秒数只列交集。
      async (page) => {
        await page.getByRole('button', { name: /^批量配置并生成（\d+）$/ }).click();
        const dialog = page.getByRole('dialog', { name: /^批量配置并生成 \d+ 个分镜$/ });
        await dialog.waitFor({ timeout: 30_000 });
        await dialog.getByTestId('bulk-provider').waitFor({ timeout: 30_000 });
        await dialog.getByTestId('bulk-duration').waitFor({ timeout: 30_000 });
        await dialog.getByTestId('bulk-duration-hint').waitFor({ timeout: 30_000 });
      },
    ],
  }),
  base('mixcut-single', '项目工作台 · 第 5 步 智能混剪（单条精准混剪）', 'ui-09', {
    href: ({ singleMixcut }) => `/projects/${singleMixcut.projectId}?tab=final-edit`,
    skipUnless: 'singleMixcutPreview',
    ready: async (page) => {
      await page.getByRole('heading', { name: '确认本次混剪要用的素材' }).waitFor({ timeout: 60_000 });
      await page.getByLabel('选择分镜组').selectOption('mixcut-real-shot-set-a');
      await page.locator('[data-mixcut-shot-set-id="mixcut-real-shot-set-a"]').waitFor({ timeout: 60_000 });
      await page.getByText('当前素材组').first().waitFor({ timeout: 60_000 });
      // 09 号票：混剪页必须占满侧栏右侧的内容区，不被侧栏盖住、不横向滚动。
      // 这是「团队版宽度」的硬事实，只量几何不放宽尺寸阈值（阈值仍在 checks 里）。
      await page.getByTestId('mixcut-shell').first().waitFor({ timeout: 60_000 });
      const shell = await page.evaluate(() => {
        const box = document.querySelector('[data-testid="mixcut-shell"]')?.getBoundingClientRect();
        const sidebar = document.querySelector("aside[data-testid='workspace-sidebar']")?.getBoundingClientRect();
        const frame = document.querySelector('[data-testid="mixcut-shell"]')?.parentElement?.parentElement?.getBoundingClientRect();
        return box ? {
          left: box.left,
          right: box.right,
          width: box.width,
          sidebarRight: sidebar ? sidebar.right : null,
          contentLeft: frame ? frame.left : null,
          contentWidth: frame ? frame.width : null,
        } : null;
      });
      if (!shell) throw new Error('混剪外壳没有画出来');
      if (!(shell.sidebarRight !== null && shell.left >= shell.sidebarRight - 1)) {
        throw new Error(`混剪外壳被侧栏盖住：外壳 left ${Math.round(shell.left)}px，侧栏 right ${Math.round(shell.sidebarRight ?? -1)}px`);
      }
      if (!(shell.contentLeft !== null && Math.abs(shell.left - shell.contentLeft) <= 1.5)) {
        throw new Error(`混剪外壳必须从内容区左边界开始：外壳 left ${Math.round(shell.left)}px，内容区 left ${Math.round(shell.contentLeft ?? -1)}px`);
      }
      if (!(shell.contentWidth !== null && Math.abs(shell.width - shell.contentWidth) <= 1.5)) {
        throw new Error(`混剪外壳必须占满内容区：外壳宽 ${Math.round(shell.width)}px，内容区宽 ${Math.round(shell.contentWidth ?? -1)}px`);
      }
    },
    actions: [async (page) => {
      await page.getByRole('navigation', { name: '智能混剪步骤' })
        .getByRole('button', { name: /预览调整/ }).click({ timeout: 60_000 });
      await page.locator('[data-mixcut-preview-keepalive][data-mixcut-preview-active="true"]')
        .waitFor({ timeout: 60_000 });
      await page.locator('[data-mixcut-preview-keepalive] [data-output-preset]').first()
        .waitFor({ state: 'visible', timeout: 60_000 });
    }],
  }),
  base('mixcut-batch', '项目工作台 · 第 5 步 批量生产', 'ui-10', {
    href: ({ project }) => `/projects/${project.id}?tab=final-edit`,
    ready: async (page) => { await page.getByText('当前素材组').first().waitFor({ timeout: 60_000 }); },
    actions: [async (page) => {
      await page.getByRole('tab', { name: '批量生产', exact: true }).click();
      await page.getByRole('tab', { name: '批量生产', exact: true }).waitFor({ state: 'visible', timeout: 30_000 });
      await page.waitForTimeout(1500);
    }],
  }),
  base('phase3-batch-prepare', '批量生产 · 真实视频素材准备', '07', {
    href: ({ project }) => `/projects/${project.id}?tab=final-edit`,
    skipUnless: ['batchScripts', 'batchStickerStates'],
    ready: async page => {
      await page.getByText('当前素材组').first().waitFor({ timeout: 60_000 });
      await page.getByRole('tab', { name: '批量生产', exact: true }).click();
      const batch = page.getByRole('button', { name: /^脚本布局验收批次/, includeHidden: true });
      await batch.waitFor({ state: 'attached' });
      if (!await batch.isVisible()) await page.getByRole('button', { name: '批次概览', exact: true }).click();
      await batch.click();
      await page.getByRole('button', { name: '准备素材', exact: true }).click();
      await page.getByRole('region', { name: '素材区', exact: true }).waitFor({ timeout: 60_000 });
      const thumbnail = page.getByRole('img', { name: '贴纸验收视频 缩略图', exact: true }).first();
      await thumbnail.waitFor({ state: 'visible', timeout: 60_000 });
      await thumbnail.scrollIntoViewIfNeeded();
      await page.waitForFunction(() => [...document.images].some(image =>
        image.alt === '贴纸验收视频 缩略图' && image.complete && image.naturalWidth > 0), null, { timeout: 60_000 });
      await thumbnail.evaluate(image => image.decode());
      if (!await thumbnail.evaluate(image => image.naturalWidth > 0 && image.naturalHeight > 0)) {
        throw new Error('准备素材必须显示实际受管视频的非空缩略图');
      }
    },
  }),
  base('mixcut-batch-scripts', '批量生产 · 多脚本与字幕设置', 'ui-10', {
    href: ({ project }) => `/projects/${project.id}?tab=final-edit`,
    skipUnless: 'batchScripts',
    ready: async (page) => {
      await page.getByText('当前素材组').first().waitFor({ timeout: 60_000 });
      await page.getByRole('tab', { name: '批量生产', exact: true }).click();
      // 多个夹具批次共存，不能依赖列表默认选中的最新批次。
      const scriptBatch = page.getByRole('button', { name: /^脚本布局验收批次/, includeHidden: true });
      await scriptBatch.waitFor({ state: 'attached' });
      if (!await scriptBatch.isVisible()) await page.getByRole('button', { name: '批次概览', exact: true }).click();
      await scriptBatch.click();
      await page.getByRole('button', { name: '脚本与口播', exact: true }).click();
      await page.getByRole('button', { name: '全选脚本', exact: true }).click();
      await page.getByRole('button', { name: '取消全选', exact: true }).waitFor();
      const overflow = await page.locator('section[aria-label="脚本与口播"]').evaluateAll(sections => sections.flatMap(section => {
        const box = section.getBoundingClientRect();
        return [...section.querySelectorAll('button,input,select')].filter(el => !el.closest('[aria-label="脚本列表"]') && el.getBoundingClientRect().bottom > box.bottom + 1).map(el => el.getAttribute('aria-label') || el.textContent);
      }));
      if (overflow.length) throw new Error(`脚本控件溢出并覆盖后续设置：${overflow.join('、')}`);
      if (await page.getByTestId('batch-script-editor').count() !== 1) throw new Error('全选脚本不应展开全部编辑器');
      const bounded = await page.getByRole('region', { name: '脚本列表', exact: true }).evaluate(el =>
        el.clientHeight <= 640 && getComputedStyle(el).overflowY === 'auto' && el.scrollWidth <= el.clientWidth + 1);
      if (!bounded) throw new Error('脚本列表必须保持有界滚动且不横向溢出');
      await page.getByRole('region', { name: '字幕样式', exact: true }).scrollIntoViewIfNeeded();
    },
    actions: [async (page) => {
      await page.getByRole('button', { name: '确认整体输入', exact: true }).scrollIntoViewIfNeeded();
    }],
  }),
  // 11 号票：批量导出的第 4 步（封面卡 + 大预览 + 一键下载全部）。
  // 夹具保证那四条成片覆盖「已导出 / 修改未导出 / 从没导出 / 渲染失败」。
  base('batch-export', '项目工作台 · 第 5 步 批量导出成片', 'ui-11', {
    href: ({ project }) => `/projects/${project.id}?tab=final-edit`,
    skipUnless: 'batchExportStates',
    ready: async (page) => {
      await page.getByText('当前素材组').first().waitFor({ timeout: 60_000 });
      await page.getByRole('tab', { name: '批量生产', exact: true }).click();
      // 第 4 步「导出成片」：等卡片与封面真的画出来（不是 sleep）。
      const exportBatch = page.getByRole('button', { name: /^导出验收批次/, includeHidden: true });
      await exportBatch.waitFor({ state: 'attached' });
      if (!await exportBatch.isVisible()) await page.getByRole('button', { name: '批次概览', exact: true }).click();
      await exportBatch.click();
      await page.getByRole('button', { name: /导出成片/ }).click();
      await page.getByTestId('batch-export-card').first().waitFor({ timeout: 60_000 });
      await page.getByTestId('batch-download-all').waitFor({ timeout: 30_000 });
    },
  }),
  // 11 号票：导出页的大预览（3:4 画面 + 信息栏）。弹窗单独量一次。
  base('batch-export-preview', '项目工作台 · 批量成片大预览', 'ui-11', {
    href: ({ project }) => `/projects/${project.id}?tab=final-edit`,
    skipUnless: 'batchExportStates',
    ready: async (page) => {
      await page.getByText('当前素材组').first().waitFor({ timeout: 60_000 });
      await page.getByRole('tab', { name: '批量生产', exact: true }).click();
      const exportBatch = page.getByRole('button', { name: /^导出验收批次/, includeHidden: true });
      await exportBatch.waitFor({ state: 'attached' });
      if (!await exportBatch.isVisible()) await page.getByRole('button', { name: '批次概览', exact: true }).click();
      await exportBatch.click();
      await page.getByRole('button', { name: /导出成片/ }).click();
      await page.getByTestId('batch-export-card').first().waitFor({ timeout: 60_000 });
    },
    actions: [async (page) => {
      await page.locator('[data-testid^="batch-export-card-open-"]').first().click();
      await page.getByTestId('film-preview-dialog').waitFor({ timeout: 30_000 });
    }],
  }),

  base('single-sticker-panel', '单条精准混剪 · 贴纸与多轨道', 'ui-09', {
    href: ({ singleSticker }) => `/projects/${singleSticker.projectId}?tab=final-edit`,
    skipUnless: 'singleStickerStates',
    ready: async page => {
      await page.getByRole('heading', { name: '确认本次混剪要用的素材' }).waitFor();
      await page.getByLabel('选择分镜组').selectOption('mixcut-real-shot-set-a');
      await page.locator('[data-mixcut-shot-set-id="mixcut-real-shot-set-a"]').waitFor();
      await page.getByRole('button', { name: /预览调整/ }).click();
      await page.locator('[data-track="video"]').waitFor();
      await page.getByRole('tab', { name: '贴纸', exact: true }).click();
      await page.getByText('2 张已放置', { exact: true }).waitFor();
      await page.locator('[data-sticker-clip-id]').first().waitFor();
    },
  }),
  base('single-sticker-animation', '单条精准混剪 · 贴纸动效浮窗', 'ui-09', {
    href: ({ singleSticker }) => `/projects/${singleSticker.projectId}?tab=final-edit`,
    skipUnless: 'singleStickerStates',
    ready: async page => { await SCREENS.find(screen => screen.id === 'single-sticker-panel').ready(page); },
    actions: [async page => {
      await page.getByRole('button', { name: /^预览动效 / }).first().click();
      await page.getByRole('dialog', { name: '选择贴纸动效' }).waitFor();
      await page.locator('[data-animation-card]').first().waitFor();
    }],
  }),

  // 贴纸接入票：批量统一审片的贴纸页签（素材库 + 动效浮窗）。
  // 夹具 `batchStickerStates` 提供「已开启包装、已有手动与自动贴纸」的成片。
  base('batch-sticker-panel', '项目工作台 · 批量统一审片 · 贴纸页签', 'ui-10', {
    href: ({ project }) => `/projects/${project.id}?tab=final-edit`,
    skipUnless: 'batchStickerStates',
    ready: async (page) => {
      await page.getByText('当前素材组').first().waitFor({ timeout: 60_000 });
      await page.getByRole('tab', { name: '批量生产', exact: true }).click();
      const batch = page.getByRole('button', { name: /^贴纸验收批次/, includeHidden: true });
      await batch.waitFor({ state: 'attached' });
      if (!await batch.isVisible()) await page.getByRole('button', { name: '批次概览', exact: true }).click();
      await batch.click();
      const reviewStep = page.getByRole('button', { name: /检查成片/ });
      await reviewStep.waitFor({ timeout: 60_000 });
      await reviewStep.click();
      await page.getByRole('heading', { name: '批量剪辑 · 统一审片' }).waitFor({ timeout: 60_000 });
      // 时间轴默认不选中任何成片；检查器的「包装」页签只在选中后出现。
      await page.getByText('01 · 贴纸来源片', { exact: true }).click();
      await page.getByRole('heading', { name: '成片 01 · 贴纸来源片' }).waitFor({ timeout: 30_000 });
      await page.getByRole('button', { name: '包装', exact: true }).click();
      const stickerTab = page.getByRole('tab', { name: '贴纸', exact: true });
      await stickerTab.waitFor({ timeout: 30_000 });
      if (await stickerTab.getAttribute('aria-selected') !== 'true') await stickerTab.click();
      await page.locator('#batch-packaging-stickers-panel').getByRole('button', { name: /^添加贴纸 / }).first().waitFor({ timeout: 30_000 });
      await page.locator('[data-sticker-clip-id]').first().waitFor({ timeout: 30_000 });
      const player = page.locator('div[aria-label="成片实时预览"]').first();
      await player.getByRole('button', { name: '封面', exact: true }).click();
      const cover = player.getByRole('img', { name: '片头封面', exact: true });
      await cover.waitFor({ state: 'visible', timeout: 60_000 });
      await cover.evaluate(image => image.decode());
      if (!await cover.evaluate(image => image.complete && image.naturalWidth > 0 && image.naturalHeight > 0
        && new URL(image.currentSrc).pathname.includes('/outputs/') && new URL(image.currentSrc).pathname.endsWith('/media'))) {
        throw new Error('暂停封面必须显示实际受管成片封面候选图片');
      }
      await player.getByRole('button', { name: '播放', exact: true }).waitFor({ state: 'visible' });
      await player.locator('[data-media-frame]').waitFor({ state: 'visible' });
    },
  }),
  // 贴纸接入票：动效浮窗六卡。这一屏单独量，因为浮窗是绝对定位弹层。
  base('batch-sticker-animation', '项目工作台 · 批量统一审片 · 贴纸动效浮窗', 'ui-10', {
    href: ({ project }) => `/projects/${project.id}?tab=final-edit`,
    skipUnless: 'batchStickerStates',
    ready: async (page) => {
      await SCREENS.find(screen => screen.id === 'batch-sticker-panel').ready(page);
      await page.locator('#batch-packaging-stickers-panel').getByRole('button', { name: /^预览动效 / }).first().waitFor({ timeout: 30_000 });
    },
    actions: [async (page) => {
      await page.locator('#batch-packaging-stickers-panel').getByRole('button', { name: /^预览动效 / }).first().click();
      await page.getByRole('dialog', { name: '选择贴纸动效' }).waitFor({ timeout: 30_000 });
      await page.locator('[data-animation-card]').first().waitFor({ timeout: 30_000 });
    }],
  }),

  base('batch-sticker-copy', '项目工作台 · 批量统一审片 · 复制贴纸弹窗', 'ui-10', {
    href: ({ project }) => `/projects/${project.id}?tab=final-edit`,
    skipUnless: 'batchStickerStates',
    ready: async page => {
      await SCREENS.find(screen => screen.id === 'batch-sticker-panel').ready(page);
    },
    actions: [async page => {
      await page.getByRole('button', { name: '复制到其他成片', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: '复制贴纸到其他成片' });
      await dialog.waitFor({ timeout: 30_000 });
      await dialog.getByRole('button', { name: '全选有效', exact: true }).click();
      await dialog.getByText('已选 2 / 2 条可复制成片', { exact: true }).waitFor();
    }],
  }),

  // ---------- 管理员侧 ----------
  base('admin-canvas', '创作画布归属（管理员）', 'ui-14', {
    audience: 'admin',
    href: () => '/canvas',
    skipUnless: 'canvasList',
    ready: async (page) => {
      await page.getByRole('link', { name: /画布删除验收/ })
        .getByText('（界面验收员工）', { exact: true }).waitFor({ timeout: 60_000 });
    },
    actions: [async (page) => {
      await page.getByRole('button', { name: '表格', exact: true }).click();
      await page.getByRole('row').filter({ hasText: '画布删除验收' })
        .getByText('（界面验收员工）', { exact: true }).waitFor();
    }],
  }),
  // 12 号票：运行总览 + 全员任务。ready 等的是「这一屏真的画出来」的落点：
  // 数量卡的固定标题 + 最近任务表/空状态；全员任务等筛选栏与结果说明。
  base('admin-overview', '运行总览（管理员）', 'ui-12', {
    audience: 'admin',
    href: () => '/',
    ready: async (page) => {
      await page.getByRole('region', { name: '任务数量' }).waitFor({ timeout: 60_000 });
      await page.getByTestId('count-running').waitFor({ timeout: 60_000 });
      await page.getByRole('region', { name: '最近任务' }).waitFor({ timeout: 60_000 });
      await page.getByRole('region', { name: '开工前还差几件事' }).waitFor({ timeout: 60_000 });
      // 等「读取运行总览…」消失，否则数量卡还是占位符。
      await page.getByText('读取运行总览…', { exact: true }).waitFor({ state: 'detached', timeout: 60_000 }).catch(() => undefined);
    },
  }),
  base('admin-overview-pause-dialog', '运行总览 · 暂停生产确认', 'ui-12', {
    audience: 'admin',
    href: () => '/',
    ready: async (page) => {
      await page.getByRole('region', { name: '任务数量' }).waitFor({ timeout: 60_000 });
      await page.getByText('读取运行总览…', { exact: true }).waitFor({ state: 'detached', timeout: 60_000 }).catch(() => undefined);
    },
    actions: [async (page) => {
      const pause = page.getByRole('button', { name: '暂停运行', exact: true });
      // 维护中时按钮禁用、没有确认框可量；这种情况下不硬点，交给下面这条断言说明。
      if (!(await pause.isEnabled().catch(() => false))) return;
      await pause.click();
      await page.getByRole('dialog').first().waitFor({ timeout: 30_000 });
      await page.getByRole('button', { name: '取消', exact: true }).click();
      await page.getByRole('dialog').first().waitFor({ state: 'detached', timeout: 30_000 });
    }],
  }),
  // 06 号票：全员任务改成服务端分页（默认 25 个制作任务）+ 当前页按发起人分组。
  // 数据由 taskHistory 钩子造 503 个制作任务 / 505 条执行记录；两个附加状态各量一次：
  // 末页（页码折叠 + 3 项）与平铺（同一批任务换展示，不改变页码）。
  base('admin-tasks', '全员任务（分页、分组与末页）', '06', {
    audience: 'admin',
    href: () => '/team/tasks',
    skipUnless: 'taskHistory',
    ready: async (page) => {
      await page.getByRole('region', { name: '筛选' }).waitFor({ timeout: 60_000 });
      await page.getByLabel('查找任务', { exact: true }).waitFor({ timeout: 60_000 });
      await page.getByTestId('task-row').first().waitFor({ timeout: 60_000 });
      await page.getByTestId('pagination').first().waitFor({ timeout: 60_000 });
      await page.getByTestId('actor-group-count').first().waitFor({ timeout: 60_000 });
      await page.getByText('读取团队任务…', { exact: true }).waitFor({ state: 'detached', timeout: 60_000 }).catch(() => undefined);
    },
    actions: [
      async (page) => {
        // 末页：直接跳页，验页码折叠后的控件与末页 3 项。
        const totalPages = Number(await page.getByTestId('pagination').first().getAttribute('data-total-pages'));
        if (!(totalPages > 7)) throw new Error(`任务分页夹具应多于一页，实际 ${totalPages}`);
        await page.getByTestId('pagination-jump').first().fill(String(totalPages));
        await page.getByTestId('pagination-jump-submit').first().click();
        await page.getByTestId('pagination-status').first()
          .filter({ hasText: `第 ${totalPages} / ${totalPages} 页` }).waitFor({ timeout: 30_000 });
      },
      async (page) => {
        await page.getByRole('button', { name: '平铺', exact: true }).click();
        await page.getByTestId('task-flat-list').waitFor({ timeout: 30_000 });
      },
    ],
  }),
  // 06 号票：旧链接/当前页外任务详情——`?taskId=<operationId>` 深链独立加载，
  // 列表仍是第一页；详情里同时有超长项目名与技术字段折叠。
  base('admin-tasks-detail', '全员任务 · 任务详情（当前页外旧链接）', '06', {
    audience: 'admin',
    href: ({ taskHistory }) => `/team/tasks?taskId=${encodeURIComponent(taskHistory.deepOperationId)}`,
    skipUnless: 'taskHistory',
    ready: async (page) => {
      await page.getByTestId('task-detail-content').waitFor({ timeout: 60_000 });
      await page.getByTestId('task-detail-off-page').waitFor({ timeout: 30_000 });
      await page.getByTestId('pagination').first().waitFor({ timeout: 30_000 });
    },
  }),
  base('admin-pools', '模型与名额（一个名额池一行）', 'ui-13', {
    audience: 'admin',
    href: () => '/team/admin/pools',
    ready: async (page) => {
      // 这一屏特有的落点：至少一个账号行（「一个名额池一行」），标题取第一条工具栏
      // （外壳那条在页面登记占用后就撤下，过渡瞬间可能并存）。
      await page.getByTestId('pool-row').first().waitFor({ timeout: 60_000 });
      await page.getByTestId('page-toolbar-title').first().getByText('模型与名额', { exact: true }).waitFor({ timeout: 60_000 });
    },
    actions: [async (page) => {
      // 展开一行：模型列表 + 正在使用的成员 + 默认收起的内部编号。
      await page.getByRole('button', { name: /^展开 / }).first().click();
      await page.getByText('包含的模型', { exact: true }).first().waitFor({ timeout: 30_000 });
      const internal = page.getByText('排查用的内部编号', { exact: true }).first();
      await internal.waitFor({ timeout: 30_000 });
      await internal.click();
      await page.getByText(/映射协议：|版本：/).first().waitFor({ timeout: 30_000 });
    }],
  }),
  // 02 号票：待核对页改版后默认只显示模型 / 项目/发起人 / 当前状态 / 通俗原因 / 费用状态，
  // 技术字段收进「核对详情」，人工表单再独立折叠。基础态与两个折叠层各量一次；
  // 夹具 `reconcileQueue` 覆盖提交未知、远端身份缺失、下载未完成、费用未知、取消意图、成功已核账。
  base('admin-reconcile', '待核对（管理员）', 'ui-02', {
    audience: 'admin',
    href: () => '/team/admin/reconcile',
    skipUnless: 'reconcileQueue',
    ready: async (page) => {
      await page.getByRole('heading', { name: '待核对任务', exact: true }).waitFor({ timeout: 60_000 });
      await page.getByTestId('reconcile-task').first().waitFor({ timeout: 60_000 });
      await page.getByTestId('reconcile-reason').first().waitFor({ timeout: 60_000 });
      await page.getByText('历史调用待核对', { exact: true }).waitFor({ timeout: 60_000 });
      await page.getByText('名额已释放', { exact: true }).waitFor({ timeout: 60_000 });
      // 等列表读取结束：出现「只看待核对」的计数说明即说明接口已经返回。
      await page.getByText(/条需要核对/).first().waitFor({ timeout: 60_000 });
    },
    actions: [
      async (page) => {
        // 第一层：核对详情（通道、远端 ID、规则版本、尝试表、技术错误）。
        await page.getByTestId('reconcile-details-toggle').first().click();
        await page.getByTestId('reconcile-details').first().waitFor({ timeout: 30_000 });
      },
      async (page) => {
        // 第二层：人工核对表单（证据必填、动作下拉、目标尝试）。
        await page.getByTestId('reconcile-form-toggle').first().click();
        const form = page.getByTestId('reconcile-form').first();
        await form.waitFor({ timeout: 30_000 });
        // 表单在通道证据下面；滚到可看见再截图，证据图才拍得到它（尺寸判定不受影响）。
        await form.scrollIntoViewIfNeeded();
      },
      async (page) => {
        // 第三层：「全部记录」= 历史记录视图。必须看到说明（包含已完成任务）和一条已完成记录，
        // 且已完成记录不再带「待核对原因」的告警条（它只是历史，不要求逐条核对）。
        await page.getByRole('button', { name: '全部记录', exact: true }).click();
        const note = page.getByTestId('reconcile-history-note');
        await note.waitFor({ timeout: 30_000 });
        if (!(await note.innerText()).includes('包含已完成的统一模型任务')) {
          throw new Error('「全部记录」必须说明它包含已完成的统一模型任务');
        }
        const settled = page.locator('[data-testid="reconcile-task"][data-attention="false"]').first();
        await settled.waitFor({ timeout: 30_000 });
        await settled.scrollIntoViewIfNeeded();
      },
    ],
  }),
  base('admin-users', '成员与账号', 'ui-14', {
    audience: 'admin',
    href: () => '/team/admin/users',
    // 交接期间页面工具栏与外壳那条都会带 <h1>，且外壳的容器也带 data-testid="page-toolbar"，
    // 所以落到「标题 span」这个唯一节点上，而不是按 heading 角色取。
    ready: async (page) => {
      await page.getByTestId('page-toolbar-title').filter({ hasText: '成员与账号' }).first()
        .waitFor({ timeout: 60_000 });
    },
    // 成员策略对话框（共用 Dialog 外壳）：打开后每档窗口都要量，确认弹窗不会被切掉。
    actions: [async (page) => {
      await page.getByRole('button', { name: '模型与额度', exact: true }).first().click();
      await page.getByRole('dialog').first().waitFor({ timeout: 30_000 });
    }],
  }),
  base('admin-resources', '公共资源发布', 'ui-14', {
    audience: 'admin',
    href: () => '/team/admin/resources',
    ready: async (page) => { await page.getByRole('heading', { name: '公共资源', exact: true }).waitFor({ timeout: 60_000 }); },
  }),
  base('admin-operations', '版本与备份', 'ui-14', {
    audience: 'admin',
    href: () => '/team/admin/operations',
    ready: async (page) => {
      // The shell toolbar and page toolbar can briefly share the same h1.
      // Wait for unique page content, not an ambiguous navigation title.
      await page.getByRole('heading', { name: '当前模块开关', exact: true }).waitFor({ timeout: 60_000 });
      await page.getByRole('button', { name: '扫描无用文件', exact: true }).waitFor({ timeout: 60_000 });
    },
  }),
  base('admin-operations-cleanup-dialog', '版本与备份 · 清理确认弹窗', 'ui-14', {
    audience: 'admin',
    skipUnless: 'cleanupCandidate',
    href: () => '/team/admin/operations',
    ready: async (page) => { await SCREENS.find(screen => screen.id === 'admin-operations').ready(page); },
    actions: [async (page) => {
      await page.getByRole('button', { name: '扫描无用文件', exact: true }).click();
      const confirm = page.getByRole('button', { name: '确认清理预览中的项目', exact: true });
      await confirm.click({ timeout: 30_000 });
      await page.getByRole('dialog', { name: '确认永久清理？' }).waitFor({ timeout: 30_000 });
    }],
  }),
  base('admin-settings', '供应商配置', 'ui-14', {
    audience: 'admin',
    href: () => '/settings',
    // 供应商配置页有筛选/图表要点，等「添加供应商」这条本页操作出现再量。
    ready: async (page) => {
      const toolbar = page.getByTestId('page-toolbar');
      await toolbar.getByRole('heading', { name: '供应商配置', exact: true }).waitFor({ timeout: 60_000 });
      await toolbar.getByRole('button', { name: '添加供应商', exact: true }).waitFor({ timeout: 60_000 });
    },
  }),
  // 05 号票：团队用量（管理员）。明细页签 + 上下分页控件 + 长列表；详情弹窗单独量一次。
  base('admin-usage', '团队用量', 'ui-14', {
    audience: 'admin',
    href: () => '/usage',
    skipUnless: 'usageLedger',
    ready: async (page) => {
      await page.getByRole('heading', { name: '团队用量', exact: true }).waitFor({ timeout: 60_000 });
      await page.getByRole('tab', { name: '制作任务', exact: true }).waitFor({ timeout: 60_000 });
      await page.getByTestId('usage-task-row').first().waitFor({ timeout: 60_000 });
      await page.getByTestId('pagination').first().waitFor({ timeout: 60_000 });
    },
    actions: [async (page) => {
      // 制作任务详情：wide 对话框、通道摘要、备用未提交、长 ID 换行。
      await page.getByTestId('usage-task-row').first().getByTestId('usage-detail-open').click();
      await page.getByRole('dialog').first().waitFor({ timeout: 30_000 });
    }],
  }),
  // 05 号票：明细切到「通道调用」后的长列表 + 调用记录详情弹窗。
  base('admin-usage-channels', '团队用量 · 通道调用明细与详情', '05', {
    audience: 'admin',
    href: () => '/usage',
    skipUnless: 'usageLedger',
    ready: async (page) => {
      await page.getByRole('tab', { name: '通道调用', exact: true }).click();
      await page.getByTestId('usage-attempt-row').first().waitFor({ timeout: 60_000 });
      await page.getByTestId('pagination').first().waitFor({ timeout: 60_000 });
    },
    actions: [async (page) => {
      await page.getByTestId('usage-attempt-row').first().getByTestId('usage-detail-open').click();
      await page.getByRole('dialog').first().waitFor({ timeout: 30_000 });
    }],
  }),
];

/** 只跑指定的屏：TEAM_ACCEPTANCE_UI_SCREENS=project-scene,mixcut-single */
export function selectScreens(ids) {
  if (!ids?.length) return SCREENS;
  const wanted = new Set(ids);
  const unknown = [...wanted].filter((id) => !SCREENS.some((screen) => screen.id === id));
  if (unknown.length) throw new Error(`未知的屏幕 id：${unknown.join(', ')}；可选：${SCREENS.map((screen) => screen.id).join(', ')}`);
  return SCREENS.filter((screen) => wanted.has(screen.id));
}

/** 屏幕声明自检：清单写错时在启动浏览器之前就报出来，而不是跑一半。 */
export function validateScreens(screens = SCREENS) {
  const seen = new Set();
  for (const screen of screens) {
    if (!screen.id || !/^[a-z0-9-]+$/.test(screen.id)) throw new Error(`屏幕 id 必须是 kebab-case：${screen.id}`);
    if (seen.has(screen.id)) throw new Error(`屏幕 id 重复：${screen.id}`);
    seen.add(screen.id);
    if (typeof screen.href !== 'function') throw new Error(`屏幕 ${screen.id} 缺少 href 函数`);
    if (typeof screen.ready !== 'function') throw new Error(`屏幕 ${screen.id} 缺少 ready 函数（必须等这一屏真的画出来）`);
    if (!['employee', 'admin'].includes(screen.audience)) throw new Error(`屏幕 ${screen.id} 的 audience 只能是 employee/admin`);
    if (screen.scope === undefined) screen.scope = 'page';
    if (!['page', 'shell', 'all'].includes(screen.scope)) throw new Error(`屏幕 ${screen.id} 的 scope 只能是 page/shell/all`);
    const checks = Array.isArray(screen.checks) ? screen.checks : ALL_CHECKS;
    for (const key of checks) if (!CHECK_KEYS.includes(key)) throw new Error(`屏幕 ${screen.id} 用了未知检查：${key}`);
    for (const key of screen.knownFailureChecks ?? []) {
      if (!checks.includes(key) && checks !== ALL_CHECKS) throw new Error(`屏幕 ${screen.id} 的 knownFailureChecks 里的 ${key} 不在 checks 里`);
    }
    if (screen.knownFailure && !/^ui-\d{2}$/.test(screen.knownFailure)) {
      throw new Error(`屏幕 ${screen.id} 的 knownFailure 必须是票号（如 ui-09）：${screen.knownFailure}`);
    }
    if (screen.knownFailure && !screen.knownFailureReason) throw new Error(`屏幕 ${screen.id} 标记了已知失败但没写原因`);
    if (!screen.checks) screen.checks = ALL_CHECKS;
    if (!Array.isArray(screen.actions)) screen.actions = [];
  }
  return screens;
}
