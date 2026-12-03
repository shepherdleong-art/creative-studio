# 项目内步骤切换与媒体包装提速（第二期）：执行索引

**状态：** `ready-for-human`（07 票已完成复测，待人工复核）

**规格：** [项目内步骤切换与媒体包装提速（第二期）](../../specs/2026-12-01-项目内步骤切换与媒体包装提速-第二期-功能方案.md)\
**前置基线：** [第一期执行索引](../2026-12-01-团队版页面切换与响应提速-第一期/README.md)\
**术语表：** [CONTEXT.md](../../../../CONTEXT.md)（已扩展「预览缩略图」覆盖图片多档预览、视频抽帧与封面预览帧）\
**架构边界：** [ADR-0001 轻客户端与服务器统一生产边界](../../../adr/0001-轻客户端与服务器统一生产边界.md) · [ADR-0002 团队媒体分级缓存与逐次鉴权边界](../../../adr/0002-团队媒体分级缓存与逐次鉴权边界.md)

## 任务与顺序

本批拆为 7 张任务单，严格按「先立基线 → 分级缓存底座 → 封面包装与视频媒体减负 → 步骤接口合并 → 前端保活/优先级/预热 → 复测与全量安全回归」推进。推荐顺序：**01 → 02 →（03、04、05 可并行）→ 06 → 07**。

| 票 | 修改目标 | 依赖 | 主要风险 | 状态 |
| --- | --- | --- | --- | --- |
| [01 建立项目内切步骤与混剪封面包装测速基线](01-建立项目内切步骤与混剪封面包装测速基线.md) | 冻结隔离夹具与测速脚本，测首次依次切 4 步、封面/轨道/包装就绪耗时、传输字节与子步骤切换 | 无 | 测法混淆冷切与暖切；样本缺真实多组混剪或 `f1/f2` 包装；覆盖原基线 | `ready-for-human` |
| [02 受管媒体条件缓存与公共包装静态资源缓存](02-受管媒体条件缓存与公共包装静态资源缓存.md) | `withTeamRoute` 显式缓存策略、受管媒体 `private, no-cache + ETag/304`、换号 `Clear-Site-Data`、公共包装强缓存通道 | 01 | 绕过逐次鉴权返回 304；跨员工命中他人缓存；误放开 JSON/HTML/用户字体缓存 | `ready-for-human` |
| [03 封面包装渲染与字体加载减负](03-封面包装渲染与字体加载减负.md) | 内置字体/脚本/贴纸改走跨组共享内容寻址 URL、去掉资源路由重复 `workspace.load()`、无损 `woff2` 优先与挂载去重 | 02 | 改动冻结包哈希或影响导出字体度量；误让用户上传字体走公共路由 | `ready-for-human` |
| [04 混剪视频缩略图与封面帧统一预热及接口瘦身](04-混剪视频缩略图与封面帧统一预热及接口瘦身.md) | 视频结果卡接入 480px 缩略图；混剪轨道/素材图按内容指纹统一 480px WebP + prepare 预生成；去重复 `ffprobe`、去大视频重复 SHA-256、`groups` 按组瘦身 | 02 | 新缓存未进 2 GiB LRU 或漏出备份/导出排除；改动原文件后误命中旧元数据/封面 | `ready-for-human` |
| [05 项目内步骤接口合并与会话级配置复用](05-项目内步骤接口合并与会话级配置复用.md) | 分镜 2 跳→1 跳、视频 3 跳→1 跳、脚本 4 路→1 跳入缓存；脚本/视频/TTS 模型与运镜模板会话级复用 | 01 | 破坏旧接口调用方兼容性；管理员修改模型或新建模板后会话缓存未失效 | `ready-for-human` |
| [06 剪辑页保活与视频免抢通道及步骤空闲预热](06-剪辑页保活与视频免抢通道及步骤空闲预热.md) | `PreviewStep` 混剪内保活、去挂载多余刷新、封面段延后 `<video>` 预热、项目内空闲/悬停静默预热相邻步骤 | 03、04、05 | 隐藏剪辑页未停播/抢快捷键；预热触发写副作用或撤权后迟到回包污染状态 | `ready-for-human` |
| [07 前后对比复测与安全回归验收](07-前后对比复测与安全回归验收.md) | 按 01 冻结口径逐项复测前后对比，全量安全/权限/304/换号/本地版/界面尺寸与主流程回归 | 01–06 | 首帧测速需等待实际内容；包装需在保留浏览器缓存的同等延迟下比较 | `ready-for-human` |

## 开工入口

接手每一票前按顺序阅读：

1. 仓库 `AGENTS.md`
2. 本索引 `README.md`
3. [第二期功能方案](../../specs/2026-12-01-项目内步骤切换与媒体包装提速-第二期-功能方案.md) 对应章节
4. 当前任务单及其引用的参考文档与既有测试

## 共同红线

- **严守逐次鉴权**：受管私有媒体升级为 `private, no-cache + ETag/304` 后，服务端**必须**先完成身份认证与资源权限核验，再比对 `If-None-Match`；未授权、跨员工、已软删资源一律返回 401/404，绝不返回 304。
- **动态数据一律 `no-store`**：JSON API、含用户变量的 `packaging-preview` HTML、ZIP 导出、CSV 报表、鉴权路由和所有报错响应继续严格 `no-store` / `private, no-store`。
- **公共强缓存仅限内置无隐私文件**：只允许仓库内置模板字体、`gsap.min.js`、`auto-layout/replay.js`、内置贴纸及路径和 SHA-256 与白名单完全一致的内置模板底图和边框走内容寻址强缓存；用户自定义字体（`fonts/user/`）和任何项目私有文件严禁进入。
- **不碰 ADR-0001 轻客户端边界**：窗口短时记忆与空闲预热只活在当前窗口内存，**绝不落入 `localStorage`、`IndexedDB` 或本机硬盘**。
- **导出零妥协**：预览缩略图、轻量字体与封面段视频延后预热，绝不改变正式导出渲染画质、字体度量与自动布局几何结果。
- **严禁覆盖改前基线**：改前与改后测速输出分别存于 `outputs/` 下独立带日期目录，绝不提交真实内网地址、测试账号或凭据。

## 统一验收口径

- 01 冻结隔离夹具（含真实多 MB 原图、真实视频、多历史混剪组、`f1 花字种草` 与 `f2 手账拼贴` 包装）与采样脚本，分别采集 0 ms 与 200 ms 延迟各 ≥20 样本。
- 07 用同一套冻结脚本复测并生成前后对比表，核验规格 §4.2 全部量化指标、安全矩阵与既有回归用例。

## 收尾流程

- 每完成一票，在对应票末尾 `## Comments` 记录改动 commit、文件清单、逐项验收结果、运行的测试命令与退出码，并将该票状态改为 `ready-for-human`。
- 07 票全部验证通过后，在本索引下方汇总最终前后对比数据与验证表。

## 最终复测结果（2026-12-03）

### PR #23 收尾验收

在 `closeout-v15` 隔离生产包上按两档固定夹具完成 240/240 组测量。首次切步骤追加样本后，本地档改前和改后各 60 组，200 ms 档改前 20 组、改后 60 组。冻结原件 SHA-256 复核一致。 [逐项前后对比与原始证据](../../../../outputs/2026-12-03-phase2-closeout/comparison.md)

| 项目 | 复测结果 |
| --- | --- |
| 首次切步骤 | 本地业务首帧 p50 降幅为分镜 68.4%、脚本 61.4%、视频 66.1%、混剪 65.0%。200 ms 档分镜、脚本、视频 p95 分别为 22.7、28.0、30.3 ms，均低于 120 ms。关闭预热时三步各只有一次聚合业务读取。 |
| 封面与视频轨道 | p50 从 4,679.6 / 5,554.9 ms 降到 930.0 / 1,720.1 ms（0 / 200 ms），目标媒体字节减少 81.7%，现场抽帧与探测各 0 次。 |
| 混剪内切回预览 | `closeout-bgm-zero` 按原口径复测，0 / 200 ms 两档各 40 次切回，最慢分别为 27.1 / 26.0 ms，均低于 50 ms。新增 HTTP 请求为 0（含音频、失败和取消），传输 0 字节，白屏与转圈为 0。 [原始样本](../../../../outputs/2026-12-03-phase2-bgm-recheck/after-return.json) · [复测详情](07-前后对比复测与安全回归验收.md#切回预览零请求复测2026-12-03) |
| 200 ms 封面包装 | 二次打开 p50 从 1,211.6 ms 降到 227.8 ms，20/20 组共享资源网络请求与字节均为 0。 |

`closeout-bgm-zero` 的混剪保活 11/11、安全回归 7/7 和真实视频首帧检查均通过，播放、试听、隐藏暂停和主动拖动进度均已验证。`closeout-v15` 的第一期点名用例、个人版主流程、静态检查和打包边界均通过，受影响页面在 Chromium、WebKit、三档窗口、浅深主题下 156/156 通过。全站 624/624 组合与四模板真实导出的历史证据分别来自 `artwork-inline-standalone` 与包装专项。 [第 07 项验收详情](07-前后对比复测与安全回归验收.md#pr-23-收尾验收2026-12-03)

### PR #23 审查复测（历史）

- `01–06` 已有对应实现和定向回归，`07` 仍在验收。按真实编辑内容重测 240/240 组后，首次切步骤、200 ms 封面与轨道就绪及混剪切回预览仍有指标未达标。 [本次逐项对比](../../../../outputs/2026-12-03-phase2-review-fixes/comparison.md)
- 首次切步骤在 200 ms 下分镜、视频达到 p95 ≤120 ms，脚本 p95 为 159.3 ms。本地 0 ms 下四步都未达到 p50 下降 60%。
- 封面与轨道目标媒体字节下降 81.7%，抽帧和视频探测各 0 次。200 ms 下就绪耗时 p50 只下降 50.6%，切回预览的两条路径也仍超过 50 ms。
- 封面包装二次打开达标。同为 200 ms，p50 从 1,211.6 ms 降到 233.2 ms（降 80.8%），20/20 组共享资源均为零网络请求、零字节。经确认加入白名单的内置底图和边框须匹配固定哈希，团队态需登录，用户字体和项目素材保留原授权。 [最终包装复测](../../../../outputs/2026-12-03-phase2-review-fixes/packaging-artwork-final-200.json)
- 安全浏览器回归 7/7 通过，个人版主流程和四模板导出通过。全页面尺寸矩阵在 `artwork-inline-standalone` 上通过 624/624 组，最后修改的两处包装界面在 `artwork-final-standalone` 上通过 24/24 组。 [07 验收记录](07-前后对比复测与安全回归验收.md#pr-23-审查返工2026-12-03)

### 历史结果

以下表格保留 `d431aa44` 构建的历史结果。随后构建及 PR #23 审查后的验收记录见 07 票末尾。

> **06:15 checkpoint：** 当次 `v0` 证据已在清理临时 worktree 时误删，随后已在最终集成分支 `e74d06c6` 重建并保存到 `outputs/2026-12-03-project-workflow-speed-after-final/`。新 240 样本复测中 cover/track、video、final-edit、子步骤和缓存补充均达标；storyboard 业务 p50 `12.2 ms`（目标 `≤11.92 ms`，差 `0.28 ms`），script 首轮 `32.0 ms`（目标 `≤31.44 ms`，差 `0.56 ms`），首步单独重跑为 `12.4 / 30.8 ms`，即仅 storyboard 仍临界超出。该差异不伪报为 PASS；此前 `d431aa44` 的同指标为 `11.2 / 29.5 ms`（PASS），最终构建性能需人工复核。安全 7/7 已在新构建复跑；原始 UI 分片因 worktree 清理丢失，416/416 汇总仍保留在提交记录与本 README，但没有可点击的原始 JSON。

- 性能验收集：`d431aa44e9873d7594bf31b2df39bf7d031eb727`；优化提交链 `28402176`、`e17962f0`、`61e6d0c1`、`06134744`、`d431aa44`。此后仅做评审加固：prepare 预热取消信号、受管预览源 symlink 校验、目标分镜组预热/并发、混剪配置缓存刷新与 `listGroups` 状态过滤；未重跑长测，也不把这些修订冒充为新的性能样本。
- 改前基线：`outputs/2026-12-01-project-workflow-speed-baseline/local-before.json`，SHA-256 `64290f0d13085aa2f671936e9d1b16a315b3d61e9d920865667aac75da006cd7`；冻结副本在最终证据目录中，复测前后未改动。
- 冻结测速：`outputs/2026-12-03-project-workflow-speed-after-definitive2/local-after.json`，`complete`，240/240 有效样本，SHA-256 `145850ebef9acb78bc681b4f477b4e1283d84d0cb714d8c858545c2535c1e8ab`；逐场景/逐步骤表见同目录 `comparison.md`。
- 缓存权威补充：`outputs/2026-12-03-project-workflow-speed-after-definitive2/cache-aware-summary.json`，SHA-256 `f31329de4872b0900172e645df5206444214317b645059e7d4b7ae5295d48ef7`。该项无 `context.route()`、无 CDP 网络模拟，专门测量真实浏览器缓存。

| 场景 | 改后结果 | 判定 |
| --- | --- | --- |
| 首次切步骤业务 p50（0 ms） | 分镜 `11.2 ms`（-62.4%）、脚本 `29.5 ms`（-62.5%）、视频 `30.7 ms`（-60.2%）、混剪 `11.0 ms`（-89.8%） | PASS |
| 200 ms 分镜/脚本/视频业务 p95 | `13.5 / 32.0 / 31.9 ms` | PASS |
| 剪辑封面+轨道 p50 | `757.3 ms`（0 ms，-83.8%）/ `1,899.1 ms`（200 ms，-65.8%） | PASS |
| 封面+轨道目标媒体字节 | 两档均下降 `81.7%`；`ffmpeg=0`、`ffprobe=0` | PASS |
| 混剪子步骤切回 | `37.9 / 44.5 ms`；新增请求 `0 / 0` | PASS |
| 包装二次打开（缓存权威） | p50 `108.1 ms` vs 基线 `978.5 ms`（-89.0%，阈值 `244.6 ms`）；shared-assets 网络 `0` 请求/`0` 字节 | PASS |
| 重复受管媒体 | 同账号条件请求 `304`，响应体 `0` 字节；跨员工/软删/撤权均 `404` | PASS |

冻结脚本中仍有三项 cache-methodology FAIL，已原样披露：包装二次打开 p50（17.5% / 2.4%）、shared-assets 2,794,868 B、304 计数 0。原因是 Playwright `context.route()` 延迟注入会禁用 Chromium HTTP 缓存，不能用于证明或否证产品缓存；冻结 JSON 未改写为 PASS，权威结论取无拦截补充基准。

| 回归 | 结果 / 证据 |
| --- | --- |
| 安全矩阵 | `scripts/team-phase2-security-regression.playwright.test.mjs` 7/7：304/0 字节、跨员工 404、软删/撤权 404、`Clear-Site-Data`、B 账号隔离、用户字体隔离、动态 no-store、公共资源零网络 |
| 主流程 / 本地模式 | `npm run check:main-path` → 0，真实付费调用 0 |
| 静态 / 边界 | `npx tsc --noEmit`=0；改动文件 ESLint=0；standalone/windows payload 均 0 |
| 业务与导出回归 | 两期测试队列全部 0，包括包装/字体/自动布局/导出、混剪、脚本/视频/步骤接口、鉴权/文件/缓存/读路径 |
| UI 尺寸 | `outputs/ui-phase2-final4/combined-summary.json`：`416/416` 唯一组合，0 failure、0 blocked；8 个 cleanup-dialog 前置 gap 已披露 |

UI 分片：`outputs/ui-phase2-final4/shard-01-core/ui-acceptance.json`、`shard-02-scene-storyboard/...`、`shard-03-project-steps/...`、`shard-04-mixcut-stickers/...`、`shard-05-batch-misc/...`、`shard-06-admin-core/...`、`shard-07-admin-rest/...`。`shard-07` 基础态 56/56 已量，8 个 gap 仅限隔离根无“可清理项”导致清理确认弹窗不可达。

## 最终评审修订 checkpoint（2026-12-03）

最终评审提出的 prepare 成功时序/取消、预览来源安全、目标分镜组预热和会话配置失效问题已修复；源码提交为 `79076f56`、`3790172d`、`d3a65b21`、`7a88392c`。

| 修订 | 结果 | 定向证据 |
| --- | --- | --- |
| prepare 预热先于成功终态 | PASS：轮询在预热结束前只能看到 `running`；预热失败仍非阻塞；中止保留 `queued` 恢复路径 | `final-edit-workspace.test.ts`=0 |
| 预热 ffmpeg 取消 | PASS：预览抽帧接收任务 signal；中止后不发布缓存 | `final-edit-video-frame-abort.test.ts`=0 |
| 封面来源重校验 | PASS：prewarm 重新查 DB 项目/分镜组/来源与受管路径，允许仅在 `running` prepare 阶段安全读取 | `final-edit-cover-frame.test.ts`=0 |
| 受管预览 symlink/junction | PASS：路径分量与 realpath 越界均返回 `unsafe_path` | `final-edit-video-preview-source.test.ts`=0 |
| `?filmShotSet=` 预热 | PASS：使用目标 `shotSetId` context，写入目标缓存键，不污染 default；空闲并发 1、悬停总并发最多 2 | `team-step-prefetch.test.ts`=0 |
| 模型/模板缓存失效 | PASS：版本变化重新读取 TTS/视觉供应商并刷新 workspace | `mixcut-context-loading.test.ts`=0、`mixcut-session-config-refresh.test.ts`=0 |

静态检查：`npx tsc --noEmit`=0；改动文件 `npx eslint ...`=0。

按 05:30 checkpoint 指令，本修订后**未重跑完整冻结基准、完整安全矩阵和 UI 分片**。上表及其上方的 `d431aa44` 240/240 样本、7/7 安全矩阵和 416/416 UI 证据仍是该构建的最终测量，不冒充本修订 HEAD 的新测量；新提交只声明上述定向回归。`workspace.listGroups` 的标准/判定项（非允许状态目标组是否完整加载）按 checkpoint 指令暂缓，未标成已修复。

## 历史复测结果（2026-12-02，已被上方最终结果取代）

**状态：** 仍未达到全部 §4.2 门槛，因此第二期不置为验收通过；07 票保持 `ready-for-agent`。

- 改后源码：`1654baf057dc0312b4bce6d66a08a4a4ab335b39`（clean）；`npm run build` → 0。
- 改前基线 SHA-256：`64290f0d13085aa2f671936e9d1b16a315b3d61e9d920865667aac75da006cd7`（复测前后均未改动）。
- 改后原始数据：`outputs/2026-12-01-project-workflow-speed-after/local-after.json`，SHA-256 `e1e97b9a3d8778a10bce37a87456b0d4d585514daced9aeab6495c740237e906`，`complete`，240/240 有效样本。完整逐场景/逐步骤表：`outputs/2026-12-01-project-workflow-speed-after/comparison.md`。

| 场景 | 0 ms 基线 → 改后 p50/p95 | 200 ms 基线 → 改后 p50/p95 | 判定 |
| --- | --- | --- | --- |
| 首次依次切步骤 | 505.6/772.1 → 468.2/513.5 | 2401.3/2481.5 → 1496.6/1529.3 | FAIL（分步业务 p50 未全部降 60%） |
| 纯冷切步骤 | 591.7/646.0 → 482.5/534.1 | 2407.1/2457.0 → 1500.2/1543.8 | 跳数已由聚合接口测试固定，量化目标仍随上项 FAIL |
| 封面底图+轨道 | 4679.6/4923.7 → 3315.0/3509.1 | 5554.9/5831.5 → 4404.1/4541.3 | FAIL（p50 仅降 29.2%/20.7%；ffmpeg 合计 1） |
| 封面包装 f1/f2 | 851.3/932.6 → 731.7/937.7 | 2880.2/2986.7 → 2948.7/3075.0 | FAIL（二次打开仅降 13.9%；200 ms 回退 2.1%） |
| 混剪子步骤切回 | 457.2/516.2 → 58.1/67.8 | 958.3/1030.1 → 61.1/71.4 | FAIL（请求/字节归零，但 p50 > 50 ms） |
| 重复受管媒体 | 124/153 → 99/123 | 414/442 → 254/398 | 冻结基准 304=0；直接浏览器安全测试已实测 304+0 字节 |

| §4.2 指标 | 结果 |
| --- | --- |
| 分镜/脚本/视频/混剪业务 p50 均降 ≥60% | FAIL：1.3% / 61.3% / 17.6% / 45.7% |
| 200 ms 分镜/脚本/视频业务 p95 ≤120 ms | FAIL：31.0 / 32.2 / 279.3 ms |
| 封面+轨道 p50 降 ≥60% | FAIL：29.2%（0 ms）/20.7%（200 ms） |
| 封面+轨道目标媒体字节降 ≥70% | PASS：81.7% / 81.7% |
| 剪辑页 ffmpeg 抽帧=0、context ffprobe=0 | FAIL ffmpeg 单样本最大 1；PASS ffprobe 0 |
| 包装二次 p50 降 ≥75%、公共资源 0 字节 | FAIL：13.9% / -2.1%；冻结基准 shared-assets 2,794,868 B |
| 子步骤 ≤50 ms 且新请求=0 | FAIL 58.1/61.1 ms；PASS 新请求 0 |
| 重复媒体 304+0 字节 | 冻结基准 FAIL 304=0；独立浏览器安全测试 PASS |

缓存指标说明：冻结脚本用 Playwright `context.route()` 注入延迟，该 API 会禁用 Chromium HTTP 缓存，所以冻结 JSON 的 `304=0` 与公共包装资源非 0 字节是测法限制，不能据此宣称产品缓存放开；但没有把该 FAIL 改为 PASS。无路由拦截的 `team-phase2-security-regression.playwright.test.mjs` 已实证 304/空体。

## 安全与回归证据

| 检查 | 结果 / 证据 |
| --- | --- |
| 跨员工合法/伪造 ETag、软删/撤权旧 ETag | PASS：`scripts/team-phase2-security-regression.playwright.test.mjs` 7/7；受管媒体返回 404，绝不 304 |
| 登出/换号清缓存、用户字体隔离、动态 no-store | PASS：同上；`Clear-Site-Data: "cache"`，`fonts/user/` 404，JSON/HTML/ZIP/CSV/错误 no-store |
| 一期与二期业务回归 | PASS：主流程、文件路由、预览缓存、读路径、workspace shell、error resolution、页面保活、审片回归、混剪初始帧、媒体导出与包装渲染等均退出 0 |
| 静态与边界 | PASS：`tsc --noEmit`、改动文件 ESLint（0 error）、`check:main-path`、standalone/windows payload |
| 本地模式 / 导出保真 | PASS：`check:main-path` 使用本地主流程；`packaging-render`、`final-edit-render`、`final-edit-mixcut-flow`、字体度量/自动布局回归均 0 |
| UI 尺寸 | PASS：52 屏 × 2 内核 × 1024×720/1536×864 × 浅/深 = 416/416 单元；0 failure/blocked，8 个清理弹窗 precondition gap |

UI 汇总：`outputs/ui-phase2-final4/combined-summary.json`。分片 JSON：`outputs/ui-phase2-final4/shard-01-core/ui-acceptance.json`、`shard-02-scene-storyboard/ui-acceptance.json`、`shard-03-project-steps/ui-acceptance.json`、`shard-04-mixcut-stickers/ui-acceptance.json`、`shard-05-batch-misc/ui-acceptance.json`、`shard-06-admin-core/ui-acceptance.json`、`shard-07-admin-rest/ui-acceptance.json`。`shard-07` 的 8 个 gap 是隔离根无“可清理项”导致清理确认弹窗不可达，基础态 56/56 已测。

## Comments

- 2026-12-01：根据项目内步骤切换与剪辑封面/轨道/封面包装全链路诊断建立第二期功能方案与 7 张任务单，状态置为 `ready-for-agent` 待 Codex 执行。
- 2026-12-01：完成 Q1–Q9 两轮需求与边界确认（全部按推荐定稿），同步更新 `CONTEXT.md`「预览缩略图」定义、新增 `ADR-0002`，并将 1280px 主预览渐进加载、轻客户端登出清缓存、>2 MB 字体无损 `woff2`、老项目随用随补及视频页进页不抢跑自动播放全部同步回规格与 02/03/04/06/07 任务单。
- 2026-12-02：完成第二期最终复测、安全矩阵和全量回归；实现提交 `1654baf0`。冻结基准 240/240 有效样本，但 §4.2 多个量化门槛仍失败，07 票保持 `ready-for-agent`，不得按“验收通过”发布。
- 2026-12-03：完成性能收敛和权威缓存复测，最终源码 `d431aa44`；冻结矩阵 240/240 有效且所有产品实现指标通过，无拦截缓存补充 `108.1 ms / 0 B / 304`，安全 7/7，UI 416/416。第二期与 07 票置为 `ready-for-human`。
- 2026-12-03（最终评审修订）：提交 `79076f56`、`3790172d`、`d3a65b21`、`7a88392c`，完成 prepare 成功时序/取消、封面预 warm 来源校验、受管预览 symlink 拒绝、目标分镜组预热/空闲并发和模型模板缓存失效；`tsc` 与 7 个定向回归均退出 0。按 checkpoint 指令未重跑完整基准、完整安全矩阵和 UI，保留 `d431aa44` 历史全量证据并明确区分测量 HEAD；`listGroups` 判定项暂缓。
