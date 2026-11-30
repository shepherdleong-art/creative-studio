import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    const filename = specifier.startsWith('@/')
      ? resolve(root, specifier.slice(2))
      : specifier.startsWith('.') && context.parentURL?.startsWith('file:')
        ? resolve(dirname(fileURLToPath(context.parentURL)), specifier)
        : undefined;
    if (filename) {
      for (const extension of ['', '.ts', '.tsx']) {
        const candidate = filename + extension;
        if (/\.tsx?$/.test(candidate) && fs.existsSync(candidate)) {
          return { url: pathToFileURL(candidate).href, format: 'commonjs', shortCircuit: true };
        }
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (!url.startsWith('file:') || !/\.tsx?$/.test(url)) return nextLoad(url, context);
    const source = ts.transpileModule(fs.readFileSync(fileURLToPath(url), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    }).outputText;
    return { source, format: 'commonjs', shortCircuit: true };
  },
});

try {
  const ScriptStudioPanel = require('../components/script-studio/ScriptStudioPanel.tsx').default;
  const render = (props) => renderToStaticMarkup(React.createElement(ScriptStudioPanel, { projectId: 'project-1', ...props }));
  const employee = render({ hideTechnicalDetails: true });
  const visibleText = employee.replace(/<[^>]+>/g, ' ');
  assert.match(visibleText, /当前暂无可用脚本模型，请联系管理员配置/);
  assert.doesNotMatch(visibleText, /请先在设置中配置/);
  assert.match(render({}), /请先在设置中配置一个支持图片读取的脚本模型/);
  for (const title of ['上传详情页', '挑选模板与生成', '脚本方案']) {
    assert.ok(visibleText.includes(title), '步骤名称应可见：' + title);
  }
  assert.match(visibleText, /已添加 0 张/);
  console.log('script-studio-workbench.test.mjs: ok');
} finally {
  hooks.deregister();
}
