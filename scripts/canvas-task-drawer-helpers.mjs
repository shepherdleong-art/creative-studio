/** 个人画布和团队界面验收共用的任务面板操作、测量与断言。 */
import assert from 'node:assert/strict';

export function mockedCanvasTasks({ count, canvasId, nodeId }) {
  return Array.from({ length: count }, (_, index) => {
    const number = index + 1;
    const failed = number % 3 === 0;
    const longError = '上游返回失败：参考图处理超时，请检查尺寸、格式与网络后重试。'
      + '\n第二行保留换行，用来确认长错误在有限高度内可读。';
    return {
      id: `mock-task-${number}`,
      runId: `mock-run-${number}`,
      canvasId,
      canvasName: '任务面板滚动隔离',
      nodeId,
      mediaKind: number % 2 === 0 ? 'video' : 'image',
      phase: failed ? 'failed' : 'succeeded',
      submissionState: 'accepted',
      slotHeld: false,
      outputAssetId: null,
      errorCode: failed ? 'mock_failure' : null,
      errorMessage: failed ? longError : null,
      cancelRequestedAt: null,
      variantIndex: 0,
      createdAt: new Date(Date.UTC(2026, 11, 15, 8, 0, number)).toISOString(),
      updatedAt: new Date(Date.UTC(2026, 11, 15, 8, 1, number)).toISOString(),
    };
  });
}

export async function readCanvasLayout(page) {
  return page.evaluate(() => {
    const rect = (element) => {
      if (!(element instanceof Element)) return null;
      const box = element.getBoundingClientRect();
      return {
        top: box.top,
        right: box.right,
        bottom: box.bottom,
        left: box.left,
        width: box.width,
        height: box.height,
      };
    };
    const metrics = (element) => {
      if (!(element instanceof Element)) return null;
      const style = getComputedStyle(element);
      return {
        tag: element.tagName.toLowerCase(),
        testId: element.getAttribute('data-testid'),
        className: typeof element.className === 'string' ? element.className : '',
        clientHeight: element.clientHeight,
        scrollHeight: element.scrollHeight,
        scrollTop: element.scrollTop,
        clientWidth: element.clientWidth,
        scrollWidth: element.scrollWidth,
        overflowY: style.overflowY,
        overflowX: style.overflowX,
        minHeight: style.minHeight,
        height: style.height,
        display: style.display,
        flex: style.flex,
      };
    };
    const editor = document.querySelector('[data-testid="canvas-editor"]');
    const toolbar = editor?.querySelector('.sc-canvas-toolbar') ?? null;
    const surface = document.querySelector('[data-testid="canvas-surface"]');
    const drawer = document.querySelector('[data-testid="task-drawer"]');
    const scrollingElement = document.scrollingElement;
    const ancestors = [];
    let current = editor?.parentElement ?? null;
    while (current && current !== document.documentElement && ancestors.length < 12) {
      ancestors.push(metrics(current));
      current = current.parentElement;
    }
    return {
      page: {
        clientHeight: scrollingElement?.clientHeight ?? 0,
        scrollHeight: scrollingElement?.scrollHeight ?? 0,
        clientWidth: scrollingElement?.clientWidth ?? 0,
        scrollWidth: scrollingElement?.scrollWidth ?? 0,
        scrollTop: scrollingElement?.scrollTop ?? 0,
        scrollLeft: scrollingElement?.scrollLeft ?? 0,
        innerHeight: window.innerHeight,
        innerWidth: window.innerWidth,
      },
      toolbar: rect(toolbar),
      editor: rect(editor),
      surface: rect(surface),
      drawer: rect(drawer),
      drawerMetrics: metrics(drawer),
      ancestors,
    };
  });
}

export async function waitForMockedTaskRows(page, count) {
  await page.waitForFunction((expected) => (
    document.querySelectorAll('[data-testid="task-drawer"] .sc-canvas-task-row').length === expected
  ), count, { timeout: 15_000 });
}

export async function setTaskDrawerOpen(page, open) {
  const currentlyOpen = await page.locator('[data-testid="task-drawer"]').count() > 0;
  if (currentlyOpen === open) return;
  await page.getByTestId('toggle-tasks').click();
  if (open) await page.getByTestId('task-drawer').waitFor();
  else await page.getByTestId('task-drawer').waitFor({ state: 'detached' });
}

export function assertNoPageOverflow(layout, label) {
  assert.ok(layout.page.scrollHeight <= layout.page.clientHeight + 1,
    `${label} 整页不得纵向溢出：${JSON.stringify({ page: layout.page, ancestors: layout.ancestors })}`);
  assert.ok(layout.page.scrollWidth <= layout.page.clientWidth + 1,
    `${label} 整页不得横向溢出：scrollWidth=${layout.page.scrollWidth} clientWidth=${layout.page.clientWidth}`);
  assert.equal(layout.page.scrollTop, 0, `${label} 整页滚动位置应保持在顶部`);
  assert.ok(layout.toolbar, `${label} 找不到编辑器工具栏`);
  assert.ok(layout.toolbar.top >= -1 && layout.toolbar.bottom <= layout.page.clientHeight + 1,
    `${label} 工具栏必须在窗口内`);
  for (const parent of layout.ancestors) {
    assert.ok(parent.scrollTop === 0 && parent.scrollHeight <= parent.clientHeight + 1,
      `${label} 编辑器外层不应滚动或裁切：${JSON.stringify(parent)}`);
  }
  if (layout.drawer) {
    assert.ok(layout.drawer.height > 0 && layout.drawer.bottom <= layout.page.clientHeight + 1,
      `${label} 任务面板必须在窗口内`);
  }
  assert.ok(layout.editor, `${label} 找不到画布编辑器`);
  assert.ok(layout.editor.bottom <= layout.page.clientHeight + 1,
    `${label} 编辑器底边必须留在窗口内：${JSON.stringify({ editor: layout.editor, page: layout.page })}`);
}

export async function visibleTaskRows(page) {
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
          bottom: box.bottom,
          visible: box.top >= drawerBox.top && box.bottom <= drawerBox.bottom,
        };
      })
      .filter((row) => row.visible && row.id);
  });
}

export async function taskRowTop(page, taskId) {
  return page.evaluate((id) => {
    const row = document.querySelector(`[data-testid="task-${id}"]`)?.closest('.sc-canvas-task-row');
    return row ? row.getBoundingClientRect().top : null;
  }, taskId);
}

export async function findBlankCanvasPoint(page) {
  return page.evaluate(() => {
    const surface = document.querySelector('[data-testid="canvas-surface"]');
    if (!(surface instanceof HTMLElement)) throw new Error('找不到画布区域');
    const box = surface.getBoundingClientRect();
    const fractionsX = [0.08, 0.16, 0.24, 0.32, 0.4, 0.5, 0.6, 0.7];
    const fractionsY = [0.25, 0.35, 0.45, 0.55, 0.65, 0.75, 0.85];
    for (const fractionY of fractionsY) {
      for (const fractionX of fractionsX) {
        const x = box.left + box.width * fractionX;
        const y = box.top + box.height * fractionY;
        const element = document.elementFromPoint(x, y);
        if (!(element instanceof Element)) continue;
        if (!element.closest('[data-testid="canvas-surface"]')) continue;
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

export async function readViewportTransform(page) {
  const style = await page.locator('.react-flow__viewport').getAttribute('style');
  assert.ok(style, '找不到 React Flow 视口样式');
  const match = style.match(/translate\(([-+\d.]+)px,\s*([-+\d.]+)px\)\s*scale\(([-+\d.]+)\)/);
  assert.ok(match, `无法解析视口变换：${style}`);
  return { x: Number(match[1]), y: Number(match[2]), zoom: Number(match[3]) };
}

export function assertViewportClose(actual, expected, message) {
  assert.ok(Math.abs(actual.x - expected.x) < 1, `${message} x=${actual.x} expected=${expected.x}`);
  assert.ok(Math.abs(actual.y - expected.y) < 1, `${message} y=${actual.y} expected=${expected.y}`);
  assert.ok(Math.abs(actual.zoom - expected.zoom) < 0.01, `${message} zoom=${actual.zoom} expected=${expected.zoom}`);
}

// 同批任务没有 DOM 差异。等本次响应体收完并跨过绘制帧后再量位置。
export async function waitForTaskPoll(page) {
  const response = await page.waitForResponse(
    (res) => new URL(res.url()).pathname === '/api/canvas/tasks', { timeout: 6_000 },
  );
  assert.ok(response.ok());
  assert.equal(await response.finished(), null);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

export async function assertLastTaskReachable(page) {
  const last = page.getByTestId('task-logs-mock-task-50');
  // 在 Playwright 点击自动滚动之前，先验证滚轮已让按钮进入面板，且中心可以接收点击。
  await page.waitForFunction(() => {
    const drawer = document.querySelector('[data-testid="task-drawer"]');
    const button = drawer?.querySelector('[data-testid="task-logs-mock-task-50"]');
    if (!button) return false;
    const box = button.getBoundingClientRect();
    const bounds = drawer.getBoundingClientRect();
    return drawer.scrollTop > 0 && drawer.scrollHeight - drawer.scrollTop - drawer.clientHeight <= 1
      && box.top >= bounds.top && box.bottom <= bounds.bottom + 1
      && button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  }, undefined, { timeout: 5_000 });
  await page.route('**/api/canvas/*/logs*', route => route.fulfill({ json: [] }), { times: 1 });
  await last.click();
  const logs = page.getByRole('dialog', { name: '运行日志' });
  await logs.getByRole('button', { name: '关闭', exact: true }).click();
  await logs.waitFor({ state: 'detached' });
}

export async function checkCanvasNavigation(page, canvasId) {
  // 通过站内链接往返；整页重载会销毁缓存，掩盖编辑器遗留的锁滚动。
  const documentRoot = await page.locator('html').elementHandle();
  await page.getByTestId('canvas-editor').getByRole('link', { name: /画布列表/ }).click();
  const item = page.getByTestId(`canvas-item-${canvasId}`);
  await item.waitFor();
  assert.ok(await documentRoot.evaluate(root => root === document.documentElement));
  const regularPage = await page.evaluate(() => {
    const main = document.querySelector('main');
    const probe = document.createElement('div');
    probe.style.minHeight = '2400px';
    // 团队缓存命中时 TeamViewOutlet 将旧路由放在 hidden inert 容器内。
    const cached = document.createElement('div');
    cached.hidden = true;
    cached.inert = true;
    cached.innerHTML = '<div data-testid="canvas-editor"></div>';
    main.append(probe, cached);
    try {
      window.scrollTo(0, 500);
      const { clientHeight, scrollHeight, scrollTop } = document.scrollingElement;
      return { clientHeight, scrollHeight, scrollTop, bodyOverflowY: getComputedStyle(document.body).overflowY };
    } finally {
      window.scrollTo(0, 0);
      probe.remove();
      cached.remove();
    }
  });
  assert.notEqual(regularPage.bodyOverflowY, 'hidden', '普通页面不得继承画布锁滚动');
  assert.ok(regularPage.scrollHeight > regularPage.clientHeight && regularPage.scrollTop > 0,
    '隐藏编辑器存在时普通长页面仍能纵向滚动');
  await item.click();
  await page.getByTestId('canvas-editor').waitFor();
  assert.ok(await documentRoot.evaluate(root => root === document.documentElement));
  await documentRoot.dispose();
  assertNoPageOverflow(await readCanvasLayout(page), '返回编辑器');
  await setTaskDrawerOpen(page, true);
  await waitForMockedTaskRows(page, 50);
  const returnedWithDrawer = await readCanvasLayout(page);
  assertNoPageOverflow(returnedWithDrawer, '返回编辑器并打开任务');
  assert.ok(returnedWithDrawer.drawerMetrics.scrollHeight > returnedWithDrawer.drawerMetrics.clientHeight);
  return { regularPage, returnedWithDrawer };
}
