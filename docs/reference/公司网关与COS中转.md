# 公司模型网关与 COS 中转 参考

> 本文中的 `gateway.example.com` 为示例域名；执行命令或配置代理前，请替换为管理员提供的实际网关地址。

> 从 `AGENTS.md` 下沉的实现细节。**动公司网关、尺寸吸附、参考图交付、尾帧或 COS 相关代码前读这里。**
> 本文里的像素组合、字节阈值、探测日期都是拿真任务跑出来的实测结论，不是推断——修改前先确认是否重新实测过。

## 启动联动（团队服务 / macOS 与 Windows 源码）

正式 Windows 团队服务由 WinSW 启动 LiteLLM。配置路径以部署的服务启动参数和工作目录为准，当前团队服务器读取 `D:\CreativeStudio\data\config.yaml`。新增公司模型后，通过该代理的 `/v1/models` 核对完整别名。工作台供应商列表只反映数据库配置，无法证明代理已加载路由。运行总览从受控 `service/resolved-services.json` 读取启用状态与端口，每 15 秒更新回环探针快照，管理员手动刷新会等待一次有界探测。旧试点 SCM 脚本和共享池的现场记录见 [2026-11-04 服务器资源接入](../2026-11-04-服务器COS与LiteLLM资源接入.md)。

公司网关联动（macOS / Windows 源码运行）：`.venv-litellm` 与 `config.yaml` 齐备时，macOS 的 `start.command` 与 `npm run dev` 的 `predev` 钩子都经 `scripts/start-litellm.sh`、Windows 的 `start-windows.cmd`（桌面壳）与 `scripts/start-windows.ps1`（dev server）都经 `scripts/start-stack.ps1 -SkipApp` 拉起 LiteLLM（端口 4000，启动参数必须显式 `--host 127.0.0.1`）；依赖锁定在 `requirements-litellm.txt`，组件缺失或 sidecar 失败只禁用公司供应商，不阻塞工作台。Windows 免安装包不走 venv：`start-stack.ps1 -Portable` 用包内 `python-runtime\python.exe scripts\start-litellm-proxy.py --config config.yaml --host 127.0.0.1 --port 4000` 启动，`stack.json` 记录 `litellmRuntime` 与实际解释器路径，`stop-stack.ps1` 按 PID + 路径归属停止。参考图的公网交付走腾讯云 COS（`CREATIVE_STUDIO_COS_*`，见 `lib/cos-media.ts`）。安全约束：本机服务（app 与代理）不得暴露到公网，公网交付只走 COS。两平台停止脚本、启动窗口 Ctrl+C、以及 UI 的关闭按钮（`/api/shutdown` 读取 `storage/run/stack.json` 的受控 `stopScript`）都会把代理一并关闭。状态文件：`storage/run/stack.json`（无 BOM JSON）。注意 `scripts/*.ps1` 必须保存为 **UTF-8 带 BOM**（PS 5.1 按 ANSI 读无 BOM 的中文会解析失败）。

macOS 启动器只对 LiteLLM 子进程清除大小写两套 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY`，避免 Codex 或终端的公网代理接管公司网关请求；这不会改变 Codex、Next 或父 shell 的代理环境。若代理客户端启用 TUN/全局路由，还必须在客户端把公司网关域名及所需私网网段置于高优先级 `DIRECT` 规则，因为进程环境变量无法绕过系统路由层截流。

常规请求沿用 `router_settings` 的 `num_retries: 0` 与 `timeout: 110` 秒。详情页中公司 DeepSeek V4.1 Flash 的 240 秒识图与脚本正文长请求通过回环代理逐次使用 `timeout: 230`，同别名的普通请求和历史短快照仍用既有时限。应用可按业务规则顺序重试。隔离验收及正式服核验和回退见[详情页识图代理时限变更与回滚](../2026-12-16-详情页识图代理超时变更与回滚.md)。

LiteLLM 1.89.2 的隔离实测使用临时 YAML 和回环假上游。普通调用到达默认时限返回 408，带请求级时限的调用可继续并成功，长时限到期则关闭上游连接。LiteLLM 消费请求体顶层的 `timeout`，传给上游的模型及请求身份保持原值。

本次应用发版可沿用通过核验的外置 YAML。正式服待应用与核验，先从实际 WinSW 服务定义确认 Python、版本及 `--config` 指向，按交付说明校验别名、默认 110 秒和零重试。应用可独立回退。如另有批准的配置漂移修正，按原 YAML 与 ACL 的备份独立恢复。

## `company-gateway-size.ts` — size 白名单、吸附与裁切映射

Seedream 5.0 Pro 同步生图的应用超时单独沿用项目 `timeoutMs`，默认 600 秒（2026-09-29 修正）；上文脚本调用的 110/120 秒约定不适用于这个同步生图分支。示例中 Seedream 5.0 Pro 和 5.5 各自设置 `litellm_params.timeout: 600`。调整代理时须同时核对这两条同步生图配置，避免继承聊天的 110 秒时限。示例不会更新已部署的外置 YAML。

2026-09-29 新增：Kling 2.5 单首帧与首尾帧均显式 `OutputConfig.Resolution=1080P`；首尾帧按腾讯文档开放精确别名，首帧 `images[0]`、尾帧 `LastFrameUrl`，两帧必须经 COS（公司链路末帧收束未新增实测）；Nano Banana 3.0/3.1 走腾讯原生 `OutputConfig` 的 1K/2K/4K；Seedream 5.0 Pro 走同步 `/v1/images/generations`，`size` 必须传 `1K`/`2K` 档位并在提示词指定画幅（具体像素在公司链路实测落默认 2K）。三款图片均采用原生像素交付。官方文档、支持范围与实测记录见 [公司模型接入与验证](../2026-09-29-公司模型接入与验证.md)。下文旧 seedream 规则不适用于精确别名 `doubao-seedream-5-0-pro-image`。

- `company-gateway-size.ts` — 公司模型网关（gateway.example.com，经本地 LiteLLM 代理转发，代理配置在 `config.yaml`）的 size 白名单与吸附逻辑；`gateway-task-image` / `openai-video` 适配器仅对公司模型把请求 size 吸附到文档允许的像素组合并（仅可灵）补 `response_format`（qiniuyun/* 实测收 `png` 并回无损 PNG——2K 3:4 约 2.8MB，而 jpeg 仅 ~300KB 压缩发糊，2026-08-21 真实任务验证；image2/seedream 维持历史 `jpeg`）；网关完成态常不带产物 URL，两个适配器都会回退用**提交时返回的原始任务 id** 拼 `/v1/videos/<id>/content` 下载（轮询响应里的 id 可能丢 model_id，拼地址不要用它）。视频侧：可灵走 §6.2 像素表（档位偏好 1K）；**Seedance 2.5 固定按火山官网 1080p 像素表送 size**（2026-09-08 真实任务核验 9:16 `1080x1920`，成片 HEVC 10bit；`response_format` 对 seedance 不发送——从未核验过）；**Seedance 2.0 fast 官方最高 720p**（同日实测传 1080p 创建前 400「resolution ... not valid for doubao-seedance-2-0-fast in r2v」），当前按方舟专用 720p 表显式送 size（3:4 为 `834x1112`），不降为 480p；**Seedance 2.0 标准版 `doubao-seedance-2-0-260128` 固定 1080p**，复用 2.5 的像素表（3:4 为 `1248x1664`）。2.0 标准版与 Fast 按精确模型区分；2026-09-21 各一条真实单图任务已确认标准版返回 `1248x1664`、Fast 返回 `834x1112`（均 24fps、H.264），见 [实测记录](../2026-09-21-Seedance2标准版与Fast分辨率实测.md)；其余比例及首尾帧仅本地请求回归覆盖。`image2-medium` 与 `qiniuyun/gpt-image-2-medium` 的当前可执行组合按下方 2026-11-12 复验记录；七牛 4K 3:4 已直出，历史 9:16 产物仍兼容裁回 3:4。开启 `nativeDelivery` 的公司模型（目前 qiniuyun/* 与 image2-*，均逐格实测过）按网关原生像素交付：`queue.ts` 的规整目标用 `companyImageDeliverySize`（名义格子比例）只裁齐比例、绝不缩放——同比例白赚网关额外像素（image2 2K 3:4 实返 1920x2560），比例略偏的裁齐（1K 3:4 → 1024x1366）；新建项目页清晰度选项对这类模型只展示 1K/2K/4K 档位与比例，不展示具体像素。

### 2026-11-12 Image 2 尺寸复验

两条精确 Medium 通道新增实测 63 格并复用此前 1 格，共 64 个旧排除组合：27 格获得原图（含尺寸回落），5 格远端失败，32 格在请求构造阶段明确拒绝。新增 63 格统一使用文生图；此前腾讯 4K 9:16 使用图生图。此证据不扩展到 low/high 等其他别名，也不代表多参考语义已验收。

腾讯 `image2-medium` 新增尺寸如下；数值是实际生成 POST 的 `size`，原图可能按通道原生像素取整，交付只裁齐比例、不放大：

| 比例 | 1K 提交 | 2K 提交 | 4K 提交 |
| --- | --- | --- | --- |
| 9:16 | 1024x1820 | 1440x2560 | 2160x3840 |
| 5:4 | 1120x896 | 2240x1792 | 3200x2560 |
| 4:5 | 896x1120 | 1792x2240 | 2560x3200 |
| 2:1 | 2048x1024 | 2688x1344 | 禁止：实返 2560x1280 |
| 1:2 | 1024x2048 | 1344x2688 | 禁止：实返 1280x2560 |
| 9:21 | 624x1456 | 1296x3024 | 禁止：实返 1088x2560 |

- 腾讯的三个 4K 长条组合在模型专用 `imageSizeTable` 中缺省，不能用 `exclude` 的 donor 语义借其他画幅绕过；普通项目、画布精确模型与统一模型均按完整组合校验。3K 继续不开放，实测多个名义尺寸回落或归并。
- 七牛仍只允许 2K/4K × {1:1,3:4,4:3,16:9,9:16}；4K 3:4 现在直接提交并返回 2160x2880，移除旧 donor 映射。1K 仍被映射为含 1080 的非法尺寸；3K、3:2、2:3、21:9 以及新增五种比例仍受网关限制。
- 本机可复核证据：`outputs/05-日志与排查/2026-11-12-canvas-image/image2-whitelist-live-results.json`，附每格回执和原图 SHA-256。服务器原始记录在数据根的 `storage/diagnostics/image2-{whitelist-exclusions,missing-ratios}-20261112-r1/`；复验只有每格一次提交，未按失败免费计费。

## `cos-media.ts` — 腾讯云 COS 参考图中转

- `cos-media.ts` — 腾讯云 COS 参考图中转。配置 `CREATIVE_STUDIO_COS_SECRET_ID` / `CREATIVE_STUDIO_COS_SECRET_KEY` / `CREATIVE_STUDIO_COS_DOMAIN`（可选 `CREATIVE_STUDIO_COS_PREFIX` 默认 `ref-images/`、`CREATIVE_STUDIO_COS_URL_TTL_SEC` 默认 86400、`CREATIVE_STUDIO_COS_SIGN_HOST`）后，`gateway-task-image` / `openai-video` 适配器提交任务时把参考图按内容 SHA-256 命名上传（GET `Range: bytes=0-0` 查重跳过重复上传）并生成 24h 预签名 GET URL 传给网关；手写 `q-sign-algorithm=sha1` 签名（`node:crypto`，零新增依赖），上传/下载都走配置的自定义域名。上传前默认压缩（`CREATIVE_STUDIO_COS_COMPRESS=0` 关闭；`CREATIVE_STUDIO_COS_MAX_BYTES` / `MAX_DIM` / `QUALITY` 可调，默认 2MB / 4096px / 90）；视频首帧/尾帧默认只有超过 4.8MB 才压缩（`CREATIVE_STUDIO_COS_VIDEO_MAX_BYTES` / `VIDEO_MAX_DIM` / `VIDEO_QUALITY` 可调，默认 4.8MB / 4096px / q95，经 `getCosVideoCompressOptions()` 读取；腾讯尾帧 LastFrameUrl 图片限 5M、首帧 FileInfos 限 10M，超过会在任务创建前 400，阈值取更小者留余量），避免视频生成起点糊掉；压缩只影响发给上游的 COS 中转副本，本地成品文件不受影响。注意 CDN 自定义域名回源会把 Host 改写成源站默认端点（如 `<bucket>.cos.ap-guangzhou.myqcloud.com`），且会把 HEAD 改写为 GET——此时必须把 `CREATIVE_STUDIO_COS_SIGN_HOST` 设为源站端点用于签名，查重不能用 HEAD。COS 未配置或上传失败时适配器回退 `local-image-url` 的本机 URL 逻辑。压缩核心导出为 `compressImageToBudget`，供 `gateway-task-image` 的 qiniuyun 免 COS 内联通道复用；该内联通道可用 `CREATIVE_STUDIO_QINIUYUN_INLINE=0` 整体关停（强制走 COS/URL，2026-09-08 为排查上游安全拦截与传输方式的关系而加，实测两者同样被拦）。密钥只放 `.env.local`，日志不得打印签名参数。公司供应商的脚本视觉调用（`completeJson` 带图片）也走这条受控传输：`tryUploadBufferToCosAndSign` 把内存图片上传 COS 后改用预签名 URL 发给模型，不内联 base64；COS 未配置时门禁（`provider-execution-gate.ts` 的 `transport_unavailable`）失败关闭。

## `image-output-normalize.ts` — 原生像素交付

- `image-output-normalize.ts` — 生成图与目标尺寸不一致时用 sharp 居中裁切并记日志。开启 `nativeDelivery` 的公司模型（qiniuyun/* 与 image2-*）只按 `companyImageDeliverySize` 推出的名义格比例居中裁切、绝不缩放：同比例即原样交付（image2 常返回比名义格更大的图，白赚像素），比例略偏的裁齐（image2 1K 3:4 实返 1024x1376 → 1024x1366），排除格 donor 裁回名义格比例；其余模型（seedream 等）仍规整到 `job.size`。团队普通项目的场景/分镜结果由 `queue.ts` 显式选择 JPG 交付：仅在网关供应商 ID 和模型都与已验证通道一致、无几何变化且完整亮度/色度 DQT 表都等于 libjpeg q95 标准表的真 JPEG 复用原字节；其余不透明图在几何规整链路内一次编码为 q95、4:4:4，透明图按实际位深判断并保留 PNG，七牛仍先取 PNG 回包。normalize 结果带真实 `format`，`queue.ts` 按它定落盘扩展名与落库 MIME——原生交付不再把 jpeg 字节写成 .png 文件。

## `local-image-url.ts` — 本地图片转 HTTP URL（COS 未配置时的回退）

- `local-image-url.ts` — 把 `storage/` 下的本地图片转成 `/api/images/...` 的 HTTP URL，供只接受真实 URL 的网关上游（腾讯等）拉取；地址默认自动探测（第一张非内部 IPv4 + `PORT`/3000），可用 `CREATIVE_STUDIO_PUBLIC_BASE_URL` 覆盖，探测不到时调用方回退 data URL。

## `gateway-media-url.ts` — 网关结果 URL 归一化与带鉴权下载

- `gateway-media-url.ts` — 网关结果 URL 归一化（把网关误配的 localhost/相对路径结果地址改写到网关 origin）与带鉴权下载（仅当目标指向网关 origin 才附 Bearer）。

## `seed.ts` — 公司供应商开箱即用补种

- 七牛 `qiniuyun/gpt-image-2.6-flare` / `qiniuyun/gpt-image-2.6-sunburst` 复用 `qiniuyun/gpt-image-2-medium` 的 LiteLLM 上游账号，以及工作台里的网关地址和名额池。部署时在 LiteLLM 配置中复制 Medium 的连接配置并替换两条模型别名，示例见 `litellm-config.example.yaml`。两个模型在项目与画布中独立选择。
- 2026-11-19 经 LiteLLM 实测，两款 2.6 的 2K 方图均交付原生 1440×1440 PNG。1K 方图被七牛改为 1080×1080 后上游拒绝，两个失败单均全额退回。工作台沿用七牛 2K/4K 尺寸表。每款成功样本的最终净额是 ¥0.486864，工作台暂按 ¥0.49/张估算，网关按 token 结算。
- 2026-11-23 在同一对参考图、同一提示词和 4K 16:9 参数下实测 Sunburst。CDN 地址单发成功、双发均报告取图超时，换成同一对象的 COS 区域源站地址后双发均交付 3840×2160 PNG。
- 画布的七牛 GPT Image 2.6 Flare 和 Sunburst 优先使用已配置为签名 Host 的 COS 区域源站。提交前用限时 Range GET 检查对象，源站不可读时沿用原 CDN 签名链接。Flare 的 4K 3:4 图生图用本地请求捕获验证。

公司 `minimax-h3` / `wan-3.0` 复用可灵 Key 与 `/v1/videos` 腾讯透传通道，使用 `FileInfos` 显式首尾帧角色和 `OutputConfig`；工作台分别默认 2K / 1080P，时长分别 4–15 / 2–30 秒。单帧与双帧都要求回环 LiteLLM + COS，不传可灵智能分镜字段。Wan 必须显式传 `OutputConfig.AspectRatio`（首帧吸附五种标准比例，adaptive 创建前 400）；H3 省略比例。各一条 4:3 双帧真实任务已确认首尾构图收束：H3 请求 4 秒实返 1920×1440 / 4.459 秒，Wan 请求 2 秒实返 1662×1246 / 视频轨道 2 秒。证据与未验收边界见 [2026-10-28 接入记录](../2026-10-28-MiniMaxH3与Wan3公司模型接入.md)。

- `seed.ts` — 启动时向 `providers` / `video_providers` / `script_providers` 写入内置供应商预设。公司供应商（图片 `image2-medium`、`qiniuyun/gpt-image-2-medium`，视频 `kling-3.0` / `doubao-seedance-2-0-fast-260128` / `doubao-seedance-2-5-260628`，脚本 `GPT-5-6-Luna-Standard`）以 `http://127.0.0.1:4000` + 占位 Key 开箱即用补种（本机 LiteLLM 不校验调用方 Bearer，上游真实 Key 由 `config.yaml` 持有）；只按 canonical ID 补缺，手工同模型行可并存，已有 canonical 行的用户连接、模型与启用状态不被覆盖。Seedance 2.5 尾帧 2026-09-08 开放并同日两条真实任务复核（`company-gateway-tail-frame.ts` allowlist，协议同 2.0 的 images[1] 双图）。结论：网关对 seedance 任务**不按像素锚定首帧**——单图任务（2.0 fast 与 2.5 相同，四条任务首帧比对）按参考图模式重构图生成，真人脸按参考图规则审核拦截；2.5 双图按「双参考图+提示词」处理：不送 size 时比例自选（3:4 图出 9:16 片）落 720p 默认；送 1080p size 后正常接受（无 400）、出 1248x1664 锁 3:4、末帧构图≈尾帧图（标注文字正确过渡），首帧仍重构。当前 2.5 与 2.0 标准版单双图都送 1080p size，2.0 fast 单双图显式送方舟 720p size；Fast 历史双图验证使用省略 size 的请求（2026-08-17），显式 720p 为后续配置调整。像素级锚定首尾帧需网关支持显式 role，待网关侧确认。豆包 TTS 由 final-edit schema 预置，真实 Key 从 `.env.local` 读取；0.6.0 免安装版的脚本调度器变量固定为 `CREATIVE_STUDIO_SCRIPT_STUDIO_ENABLE_SCHEDULER=1`。

## 红线（这几条同时留在 AGENTS.md）

2026-10-09 七牛可灵智能分镜出现上游兼容问题：本地适配器经 LiteLLM 已确认发送 `intelligence`，但新建真实任务仍回 `modelink_task_failed` 并报告 `intelligent` 无效。单条授权对照关闭智能分镜后成功；旧任务重试保留原开关。不要将本地请求测试通过等同于真实恢复，见 [排查与对照证据](../2026-10-09-七牛可灵智能分镜上游排查.md)。

七牛可灵 `qiniuyun/kling-3.0` 通过本机 LiteLLM + 公司 `/v1/videos`：`images[0]` 首帧、`end_image_url` 尾帧；Pro 默认配公司 1K 名义 `size`（3:4 实测 `1024x1366` → `1244x1660`），单提示词智能分镜用 `multi_shot=true` + `shot_type=intelligence`，关闭显式 false，不传 `multi_prompt`。上游枚举为 `intelligence` / `customize`，`intelligent` 会被拒绝。首尾帧/清晰度证据见 [2026-09-10 验证记录](../2026-09-10-七牛Kling-v3公司通道首尾帧验证.md)。

七牛可灵 4.0 的图生视频画幅由首帧决定。2026-11-25 公司网关拒绝了携带 `size=1080x1440` 的关键帧请求。项目与画布的关键帧请求仅发送 `resolution` 指定清晰度。画布选择固定比例时居中裁切关键帧的 COS 上传副本，自动档跟随原首帧。[七牛图生视频接口](https://docs.modelink.ai/api/video-fal-kling-v4)

2026-11-26 公司网关实测拒绝全能参考的显式 `aspect_ratio=3:4`。普通项目、画布和一键成片选择可灵 4.0 的 `3:4` 时，清晰度固定为 `1080p`。按 EXIF 显示方向居中裁切参考图或关键帧的上传副本，按需压到 10 MiB 以内。全能参考使用 `image_urls` 和 `adaptive`，关键帧请求由首帧决定画幅。两种请求都在原提示词前加上 3:4 竖屏构图要求和「目标画幅：1242×1656 像素，3:4 竖屏。」任务快照保存用户选择的比例，参考图顺序、用途和原文件均保留。720p、3 秒的既有样本中，720×960 参考图实返 836×1116。另一条 1080p 实测用未经裁切的 720×1280 参考图，实返 1920×1080。含图片的任务只裁齐一个编码对齐单位以内的像素误差（宽最多 6、高最多 8 像素），超出容差的带图回片标记为画幅不符。纯视频参考沿用居中裁切，保留音轨。1080p 预设将通过画幅验收的视频等比规整到 1242×1656；尺寸已匹配的原片直接交付。[七牛可灵 4.0 参考生视频参数](https://docs.modelink.ai/api/video-fal-kling-v4#createKlingV4ReferenceToVideo)

- 本机服务（app 与 LiteLLM 代理）**不得暴露到公网**，公网交付只走 COS。
- COS 密钥只在 `.env.local`，签名参数绝不进日志。
- 公司尾帧必须走本机 LiteLLM + 两帧都用 COS 预签名 URL；任一 gate 或上传失败必须在 POST 前 fail closed。
- 未配置 COS 时，公司脚本供应商的视觉调用由 `provider-execution-gate.ts` 以 `transport_unavailable` fail closed，不许退回内联 base64。
