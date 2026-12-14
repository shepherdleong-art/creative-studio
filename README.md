<p align="center">
  <img src="./public/icons/app-icon-128.png" alt="" width="72" height="72">
</p>

<h1 align="center">林视 Lin's Vision</h1>

<p align="center"><strong>AI 产品图与短视频创作工作台</strong></p>

<p align="center">
  <a href="#创作流程">创作流程</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#团队使用">团队使用</a> ·
  <a href="#开发与文档">开发与文档</a> ·
  <a href="./LICENSE">GPL-3.0-only</a>
</p>

林视（Creative Studio）是一款面向电商创作者和团队的产品图与短视频工作台，支持 Windows 和 macOS。你可以从一张产品图开始，逐镜挑选画面、修改口播，也可以用同一批素材剪出多个脚本版本，集中审片后批量导出。

![智能混剪预览调整界面，左侧为沙发素材，中间为成片预览和多轨时间线，右侧为视频包装](./docs/images/readme/mixcut.png)

*林视创作台 · 智能混剪。本文截图使用仓库样图和演示项目，未调用外部模型。*

## 创作流程

| 你想做什么 | 从哪里开始 | 可以怎样做 |
| --- | --- | --- |
| 逐镜制作产品视频 | **常规项目** | 从产品图生成场景、组织分镜、编写口播、生成视频，最后混剪成片 |
| 试做多个脚本版本 | **[一键成片](./docs/reference/一键成片.md) · Beta** | 在员工工作台上传场景图和详情页，确认脚本、试听配音、生成样片，局部返工后导出 MP4 |
| 用已有视频批量出片 | **混剪 → [批量生产](./docs/reference/批量生产模块.md)** | 按脚本分配镜头，统一审片，逐条调整封面、字幕和包装 |
| 比较不同生成方案 | **[创作画布](./docs/reference/创作画布.md) · 按需开启** | 连接素材、提示词、图片和视频生成节点，用同一组参考素材尝试不同组合 |

### 从一张产品图到一条成片

```mermaid
flowchart LR
  A[产品图] --> B[场景图] --> C[分镜] --> D[脚本] --> E[视频] --> F[混剪]
  G[商品详情页] --> D
  H[已有视频] --> F
  F --> I[单条精准混剪]
  F --> J[批量生产]
```

以一款橄榄绿沙发为例，先挑一张满意的客厅场景作为参考，再分别做全景、扶手和靠背特写。分镜重做会保留历史候选，选好版本后就能继续生成视频。

- **写口播**　从[商品详情页提取卖点](./docs/reference/详情页智能脚本生成.md)，核对原图和文案，再按受众、平台和语气生成不同脚本。
- **剪画面**　选择本组视频，分析可用片段，生成配音并对齐字幕。在时间线上替换镜头、调整节奏或添加配乐。
- **做包装**　用[四套视频包装模板](./docs/reference/视频包装.md)调整封面、标题、卖点和贴纸。可以导出成片，也可以下载包含脚本、素材和分镜历史候选的项目 ZIP。

<details>
<summary>查看常规项目的素材选择界面</summary>

![在混剪步骤选择当前分镜组的七条视频，查看缩略图、时长和画幅](./docs/images/readme/materials.png)

</details>

<details>
<summary>查看一键成片的素材准备界面</summary>

![一键成片中分别添加商品场景图与详情页](./docs/images/readme/one-click-film.png)

</details>

## 快速开始

- **已有 Windows 免安装包**　解压到本机可写目录，双击包内的 `start-windows.cmd`。
- **已有团队账号**　使用团队提供的客户端和登录地址，首次登录后修改密码。

### 从源码启动个人版

Windows 和 macOS 均可使用。请准备 Git、npm 和 **Node.js 22.x**。Electron 依赖要求至少 22.12.0，建议使用本项目验证过的 22.22.3，以便直接运行 TypeScript 测试。

```bash
git clone https://github.com/shepherdleong-art/creative-studio.git
cd creative-studio
npm ci
npm run dev -- --hostname 127.0.0.1 --port 3000
```

打开 [http://127.0.0.1:3000](http://127.0.0.1:3000)。仅浏览界面无需模型密钥。看到 LiteLLM 未启动的提示时，仍可使用独立配置的供应商。停止服务请在启动窗口按 Ctrl+C。

1. 打开「供应商配置」，选择图片接口，填写 Base URL、API Key 和模型名，启用要试用的供应商。
2. 回到首页，点「新建项目」，上传产品图。先生成一张场景图，确认画面比例、产品细节和费用符合预期。
3. 继续制作时，按需配置脚本、视频、视觉分析和语音服务。不同模型支持的输入、时长和计费方式各有差异。

源码版默认关闭创作画布和详情页脚本的后台调度。需要使用这些功能时，先查看[可选功能开关](./docs/reference/运行与接入.md#可选功能开关)。

### 桌面版与视频包装

从源码首次使用视频包装、启动桌面版或执行生产构建前，先在仓库根目录下载包装依赖和浏览器运行时。

```bash
npm run setup:packaging
```

先停止网页版，再选择桌面入口。个人源码版的两个入口默认共用一份数据。

| 平台 | 网页版 | Electron 桌面版 |
| --- | --- | --- |
| Windows | `npm run dev:win` | 双击 `start-windows.cmd` |
| macOS | 双击 `start.command` | 双击 `start-desktop.command`，更新源码后运行 `./start-desktop.command --rebuild` |

从源码首次启动桌面版时，启动器会构建应用并使用本机随机端口。换端口、强制重建、关闭服务和免安装包用法见[运行与接入](./docs/reference/运行与接入.md)及 [macOS 说明](./MACOS.md)。

## 团队使用

个人版默认在本机保存和处理项目。团队版由服务器集中管理项目、任务和模型资源，员工通过客户端访问。

| 角色 | 工作区 | 常用操作 |
| --- | --- | --- |
| 创作成员 | 林视创作台 | 新建项目、追踪任务、处理失败项、下载成片、查看个人用量 |
| 管理员 | 林视控制台 | 管理成员和供应商、分配模型名额、维护公共资源、核对团队用量、查看版本与备份 |

Mac 上可用[本地团队控制台](./team-desktop/README.md)体验团队流程，数据与个人版隔离。已有服务器的管理员可查阅[账号初始化与恢复](./docs/reference/运行与接入.md#团队账号初始化与恢复)和[团队统一模型调度](./docs/reference/团队统一模型调度.md)。

## 模型与数据

- **模型接入**　图片、脚本和视频服务可分别配置。支持 OpenAI 兼容接口及可灵、Seedance 等视频模型的相应通道。使用组织网关时请参考 [LiteLLM 配置](./docs/reference/运行与接入.md#组织模型网关)。
- **素材外发**　调用外部模型时，相关素材和提示词会发送给所选服务，可能产生费用。需要公网地址的参考素材通过[腾讯云 COS 中转](./docs/reference/运行与接入.md#参考素材中转)。请勿将本机工作台或代理开放到公网。
- **数据保管**　个人源码版默认以项目目录为数据根，可用 `CREATIVE_STUDIO_DATA_ROOT` 指定其他位置。数据库 `data/workbench.db` 含供应商配置和密钥，`storage/` 保存媒体和日志。备份时请妥善保管两者，分享源码时排除它们以及 `.env.local`、`config.yaml`。

## 开发与文档

界面使用 Next.js 16、React 19、TypeScript 和 Tailwind CSS 4。SQLite 保存项目与任务，Sharp 处理图片，FFmpeg / FFprobe 负责媒体探测和渲染，Electron 提供桌面窗口。

| 命令 | 用途 |
| --- | --- |
| `npm run check:main-path` | 用模拟供应商和临时数据检查从上传到成片、ZIP 导出的[主流程](./docs/reference/主流程检查.md) |
| `node scripts/db-migrations.test.ts` | 运行单项测试。其他测试见 [scripts](./scripts/) |
| `npm run lint` | 运行 ESLint |
| `npm run build` | 生成生产构建，收集桌面运行资源 |
| `npm run start -- --hostname 127.0.0.1` | 在本机运行生产构建 |

更多参考文档见[供应商与队列](./docs/reference/供应商与队列.md) · [单条素材分析](./docs/reference/单条素材分析.md) · [打包与桌面运行](./docs/reference/打包与桌面运行.md) · [文档目录](./docs/reference/)。

## 许可证

Copyright (C) 2026 liangpeijian

本项目采用 [GNU General Public License v3.0 only](./LICENSE)。分发本项目或修改版本时，请遵守 GPL-3.0 的条款并提供相应源码。第三方服务、模型及其输出可能适用各自的条款或许可证。
