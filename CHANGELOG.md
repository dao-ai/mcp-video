# 更新日志

本文件记录 `@dao-ai/mcp-video` 的公开变更，格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

- **MCP 工具 / 参数变化** → minor（0.x 阶段也照此递增）
- **纯修复、纯性能** → patch
- 破坏性变更（参数改名、默认值改动导致行为不同）会在当条里明确写「不兼容」

## [0.16.0] - 2026-12-23

### 新增

- **外部页面的场景子域名同源代理**：`preview_scene` 指向 http(s) 站点时，预览壳不再嵌原地址（跨源读不到 `window.__seek`，时间轴只能改时钟），而是打开 `/scene/<id>` 后 302 到 `http://<id>.scene.localhost:<端口>/__preview`，页面本身在 `<id>.scene.localhost:<端口>` 上按**原站路径原样透传**（`/render/demo` 仍是 `/render/demo`，HTML 不做任何改写），因此与预览壳同源、可直接调 `__seek`，同时保留 Next dev 的客户端路由与 HMR（WebSocket 一并转发）。场景子域名只服务已登记的那一个场景，Host 头解析不到会话即 404，`/__preview` 仍需令牌（Bearer 或 `?token=`）。`VIDEO_MCP_SCENE_PROXY=0` 关闭，退回原行为。实测：Next 16.5.3 演示页经代理后 `__seek` 为函数，时间轴拖到 2 s 画面文字变 `2.01 s`，无 console 错误。
  - 为什么不走子路径：`/scene/<id>/proxy/<原路径>` 需要改写 HTML 里的 `/_next/`、`url(/` 等前缀，而 Next dev 的客户端路由按 `location.pathname` 认路由，路径被塞前缀后认不出就不启动 hydration——HTML 与源站逐字节等价也照样不挂载（已实测确认）。

### 修复

- **HTTP 模式支持多客户端 / 客户端重连**：以前全进程共用一个 `StreamableHTTPServerTransport`，第二个客户端 `initialize` 直接返回 400「Server already initialized」，客户端进程重启后必须重启服务。现在每个会话各建一套 server + transport（按 `mcp-session-id` 分桶），`initialize` 无会话 ID 时新建会话，未知会话 ID 返回 404 并提示重新 `initialize`。客户端异常退出不发 `DELETE` 的会话按空闲时长回收（`VIDEO_MCP_SESSION_IDLE_MS`，默认 1 小时），`shutdown` 逐个关闭。为此把 `McpServer` 构造改成 `createMcpServer()` 工厂，stdio 仍只用一套。
- **预览页不再把「跨源」误报成「页面未暴露 `__seek`」**：外壳页现在分三态判定——同源且有 `__seek`（可逐帧定位）、同源但没 `__seek`（提示页面未暴露）、跨源（提示浏览器禁止读取 iframe 内部、时间轴只改时钟，并给出改用内联 HTML / `file:///` / 同源代理的建议），状态栏文案与 `data-state` 一一对应；另外补了「暴露了 `__seek` 但调用抛错」的提示。
- **页面刚加载就误报「未暴露 `__seek`」**：客户端组件的 `window.__seek` 要等 hydration + `useEffect` 才挂上，此前 iframe `load` 时立刻判定，慢一点就闪一条「未暴露」警告。现在 load 后先进入探测态（不显示告警），每 200 ms 复探，出现即转为可逐帧定位，4 秒仍没有才判定未暴露。

### 内部

- `startHttpServer()` 改为导出并返回 `{ port, close }`（传 `port: 0` 起临时端口、`installSignalHandlers: false` 不抢进程信号），新增 `test/http-scene-proxy.test.ts` 覆盖 302 跳转、`/__preview` 401/405、未知场景 404、原路径透传、源站跳转改写、令牌不泄漏；为此 `index.ts` 的入口改成 `isDirectRun()` 守卫，被 import 时不再顺手起 stdio 服务。
- `shutdown` 里补 `httpServer.closeAllConnections()`，SIGTERM 不再被长连接拖住。

## [0.15.0] - 2026-12-23

### 新增

- **服务地址自动跟随 `next dev`（`.next/dev/lock`）**：`next dev` 会把 `pid / 端口 / 地址` 写进 `<项目>/.next/dev/lock`，现在优先用它，`VIDEO_MCP_BASE_URL` 仍是最高优先、默认 `http://localhost:3000` 为兜底。`next dev -p 4100`、端口被占用自动换端口、`--hostname 0.0.0.0` 都不再需要手配环境变量。只有 lock 里记录的进程**还活着**才采用；残留 lock 回落默认端口并在 `check_dev_server` 结果里说明「pid 已退出」。从当前目录逐级向上找项目，也认得 `<repo>/site` 这种 Next 应用在子目录的布局；新增 `VIDEO_MCP_NEXT_APP_DIR` 直接指定项目根。新模块 `src/dev-server.ts`。
- **渲染前的编译预检（`/_next/mcp`）**：`render_video` / `render_still` / `render_storyboard` 与 CLI `render` / `still` 在采集前先问 dev server「这条路由能编译吗」——先 `compile_route`（按 URL path 精确定位，返回该路由自己的问题），不可用时退回 `get_compilation_issues`（全站模块图，不需要浏览器）。有 error 级问题立刻中止，一个帧都不采，并返回 `文件:行:列 + 标题 + 代码帧`；warning 只提示；路由不存在提示「会得到 404」但不阻断。端点未开启（旧版 Next、未开 `experimental.mcpServer`、网络抖动）一律静默跳过，绝不挡住正常出片；`VIDEO_MCP_SKIP_PREFLIGHT=1` 可整体关闭，`dryRun` 不触发。新模块 `src/next-mcp.ts`（JSON 与 SSE 两种传输、按需补 `initialize` 握手）。
  - `check_dev_server` 同步升级：返回地址来源（env / lock / default）、lock 的 pid、编译预检结论与逐条问题；出现编译错误时 `isError: true`。
  - 实测（Next 16.5.3 + Turbopack）：正常路由预检 302 ms；故意写 `import` 不存在模块的页面，119 ms 返回 `Module not found` 与出错行，CLI 退出码 1、浏览器一次未启动，修好后同一命令正常出帧。
- **导出前的 Web 场景预览（`preview_scene`）**：正式渲染前先把 Next.js 页面 / 任意 URL / 内联 HTML 挂到本地预览页，按目标画幅（vertical / square / landscape / portrait 或自定义宽高）框住画面，拖时间轴调用页面 `window.__seek(tMs)` 逐帧定位。只查看源画面，**不采集帧、不编码、不产生成片**；确认满意后再调 `render_video` / `render_storyboard` 出片。预览会话约 30 分钟过期，落地的临时 HTML 自动回收。
  - HTTP 路由：外壳页 `/scene/<previewId>`，内联 / 本地文件由同源 `/scene/<previewId>/page` 下发（同源才能访问 `contentWindow.__seek`）；外部站点直接嵌原地址。
  - 预览链接支持 `?token=<令牌>` 在浏览器直接打开，与 `Authorization: Bearer` 等效校验。
  - 新模块 `src/scene-preview.ts`（会话登记 / 过期清理 / 外壳页生成纯函数），单测 `test/scene-preview.test.ts`。
  - 外壳页左右分栏：左侧大舞台按可用宽高自适应缩放画面，右侧栏放画幅/时长/帧率信息、时间轴、播放按钮与说明；窄屏（≤860px）自动退回上下结构。
  - 播放控制为 SVG 图标按钮组：回到开头、播放/暂停、上一帧、下一帧步进；播放/暂停图标随状态切换，步进按帧率折算一帧毫秒数（30fps ≈ 33ms/帧）。
  - **适用形态**：`preview_scene` 工具、`/scene/<id>` 与 `/preview/<jobId>` 预览都挂在常驻 HTTP 服务上，仅 MCP / HTTP 形态可用；纯 CLI（`render` / `still` / `poster`）无对应预览子命令，CLI 核对画面用 `still` 出静帧。

### 修复

- **预览链接端口 / 令牌跟随命令行参数**：`--port`、`--token` 以前只用于监听，工具拼预览链接时只读环境变量，命令行覆盖端口会拼成默认 3001。现在记录实际监听的 host / port / token 供工具回拼。
- **同源预览 iframe 子请求继承父页令牌**：内联 / 本地文件走同源 `/scene/<id>/page` 下发时，iframe 子请求不带令牌被 401，预览画面打不开；现在外壳页脚本把父页链接里的 `?token=` 拼到同源子地址，外部 http(s) 站点为绝对地址，不拼本地令牌。

- **导出页面里的 Web Audio 合成声音（`pageAudio`）**：动画页用 `AudioContext` 代码合成的音效，现在能直接跟着画面进成片，不用另存音频文件。做法是**换时钟**而不是录音：页面脚本执行前注入拦截脚本，把 `new AudioContext()` 换成等长的 `OfflineAudioContext`，并让 `currentTime` 跟着拍摄时间轴走；页面照原样建节点、`start(ctx.currentTime + x)`，拍完 `startRendering()` 一次渲成 WAV 交给 ffmpeg。因为跟画面是同一条时间轴，所以是**采样级对齐**：`startOffsetSec` 从第 2 秒开拍，声音就从第 2 秒开始，没有录制漂移。`OfflineAudioContext` 不受自动播放策略限制，headless 无声音设备也能跑。
  - `render_video`：新增 `pageAudio`、`pageAudioVolume`；不传 `durationSec` 且页面声明了 `window.__meta.durationSec` 时按页面时长出片。没给 `audioPath` 时页面音效作主音轨，给了就降级成 0 秒起播的附加轨道，BGM/ducking/−14 LUFS 照常生效。
  - `render_storyboard`：每段新增 `pageAudio`，按该段 `durationSec` 与 `startOffsetSec` 各自抓取，拼接后音轨连续；转场链的 `hasAudio` 判定同步跟着走。
  - CLI：`render --page-audio [--page-audio-volume N]`。
  - 新模块 `src/page-audio.ts`（拦截脚本 + PCM 分块回传 + WAV 封装 + 窗口裁剪纯函数），`preparePage` 支持 `initScript` 在 `goto` 前注入。
  - 实测：6 秒页 beep 落在 0.25 s / 0.75 s、间隙 −90 dB；`--start-offset 2 --duration 2` 窗口对齐；分镜 2 段 + fade 0.5 s 成片 3.50 s、音轨连续 −6.1 dBFS。自检脚本 `test/page-audio.mjs`、`test/page-audio-render.mjs`、`test/page-audio-storyboard.mjs`，单测 `test/page-audio.test.ts`。
  - 边界：页面里 `<audio>` / `new Audio()` 播的文件不在拦截范围（那是素材，直接用 `audioPath`）；页面若用 `performance.now()` 排音会按虚拟时钟重复调度；`createMediaStreamDestination()` 是空壳。

## [0.14.0] - 2026-12-21

### 新增

- **`page` 写成普通本地路径会自动按文件打开**：`./scene.html`、`test/scene.html`、`E:\a\scene.html` 只要 stat 到真实文件，就转成 `file://` URL 并打一行日志（`page 是本地文件，已按文件打开：file:///…`），不再拼成 `localhost:3000/test/scene.html` 静默出一张 404 空白片。判定保守：带 http(s)/file/data 协议、无扩展名（`/render/demo` 这类路由）、目录、不存在的路径都不动，仍走原来的路由逻辑。MCP 工具与 CLI（`render` / `still`）共用。

### 变更

- **默认自动分片**：不传 `shards` 时按片长、逻辑核数和空闲内存自动挑片数——片长 ≥ 8 秒、逻辑核 ≥ 4、空闲内存 ≥ 1.5 GB 取 2 片；逻辑核 ≥ 12 且片长 ≥ 30 秒取 3 片；其余情况 1 片。透明底、`keepFrames`、`workers>1` 一律不分片。显式传 `shards: 1` 即可回到单进程。命令行 `render` 用同一套规则（`--shards`）。
- **每帧只等 1 帧 rAF**：`__mcpSeek` 后原来等 2 帧再截图，现在默认 1 帧。依据：CDP `Page.captureScreenshot` 自身会强制一次新合成，实测 1 帧与 2 帧出的帧 JPEG 字节完全相同（内联 WAAPI 场景与 Next.js 画布页各 8 个时间点），整片 SSIM 1.000000。新增 `frameSync`（MCP 参数）/ `--frame-sync`（CLI）可选 `single | double`，给在 rAF 里再做异步更新的页面留退路。
- **命令行 `render` 也走边采边编**：以前 CLI 固定「全部帧落盘 → 再编码」，现在与 MCP 工具共用 `captureAndEncode`，帧直接进 ffmpeg stdin（`--keep-frames` 时仍落盘）。
- **页面就绪判定更宽松**：`page.goto` 由 `networkidle` 改为 `domcontentloaded`，再把 `networkidle` 当有界等待（默认 3 秒，超时不算失败）。有轮询/长连接/HMR 的页面不再卡满 45 秒超时后整条渲染失败；字体与图片仍在后面显式等待。

### 性能

本机 i5-8350U（4 物理核 / 8 逻辑核）、1080×1920 / 30 fps / crf18：

| 场景 | 0.13.x | 0.14.0 | 变化 |
| --- | --- | --- | --- |
| 8 秒 240 帧（CLI） | 29.3 s | 23.9 s | −18% |
| 15 秒 450 帧（CLI） | 56.2 s | 34.1 s | −39% |
| 6 秒 180 帧（Next.js 画布页，MCP） | 28.8 s | 24.0 s | −17% |

分片单独看：8 秒片 1 片 29.3 s / 2 片 24.6 s / 3 片 28.4 s；15 秒片 56.2 s / 42.7 s / 47.5 s。这台机器 3 片会因物理核与内存不足退步，所以自动策略保守取 2。

### 修复

- 页面有轮询或长连接时 `goto(waitUntil:"networkidle")` 会等满 `readyTimeoutMs` 再抛错、整条渲染失败——改为有界等待，不再误判。

### 说明

- 自动分片对 `budgetSeconds` 预估没有影响（估算仍是偏保守的单进程口径），只会让实际更快，不会误拒。
- **`page` 路径提示进到服务说明与各工具参数描述**：Next.js 路由 / 完整 URL / 本地文件（必须 `file:///` 绝对地址）三种写法；直接写 `./a.html`、`E:\a\a.html` 会被当成路由拼到 `BASE_URL` 后面、静默渲染出 404 空白页。同一提示写进 CLI `--help`、缺 `--page` 的报错文案、README 与 `docs/mcp-usage.md` 的常见报错表；README 里两处错误的 `--page ./scene.html` 示例一并改成 `file:///` 写法。

## [0.13.0] - 2026-12-21

### 新增

- `render_video` / `render_storyboard` 支持 `idempotencyKey`；显式键或 MCP `_meta.requestId` 可让超时重试复用既有任务，参数指纹变化时拒绝误用。
- 新增 `--http` Streamable HTTP 模态（默认仍为 stdio），支持 bearer token 鉴权、健康检查和可配置监听地址/端口。
- 增加透明底格式约束：新增 `transparentFormat=webm|hevc` 和 CLI `--transparent-format`；HEVC Alpha 未通过可复现验证时明确拒绝，不再误交普通 HEVC MP4。
- `render_video` / `render_storyboard` 新增 `audioTracks`，支持最多 16 条附加音轨按片内绝对秒定位、音量和淡入淡出。
- 任务落盘新增原始渲染参数与工具类型；`get_render` 返回复刻 recipe，`list_renders(includeParams=true)` 可为成片关联参数和 jobId。
- `render_video` / `render_storyboard` 支持 `dryRun`、`budgetBytes`、`budgetSeconds`；新增 CLI 对应参数与环境变量兜底，提交前估算帧数、磁盘占用和耗时。
- CI 新增 Ubuntu Hosted 真实浏览器渲染；冒烟同时覆盖工具清单、dry-run、预算拒绝、成片时长和产物回收。
- 新增 `rerender_asset`；可按已完成任务的原始参数提交新任务或 dryRun，并支持覆盖参数。
- HTTP 模式新增 `/preview/<jobId>` 与 `/assets/<jobId>/<文件名>`；支持多比例成片切换、Range 媒体播放和 Bearer 鉴权。
- 新增 MCP Apps 预览资源 `ui://mcp-video/preview/{jobId}` 与工具 `_meta.ui.resourceUri`；支持客户端在对话内展示资产状态。
- 新增 `resume_render` 与 `interrupted` 任务状态；进程重启后可区分已落盘成片与中断任务，并按原参数重新恢复。
- 新增 Dockerfile、docker-compose 和 npm Docker 命令；容器内统一包含 Node.js、Chromium、FFmpeg 和 HTTP 服务。
- 新增 `import_asset`；可从公开图片/视频 URL 导入受控素材目录，并校验私网地址、类型和大小上限。
- 新增合规来源清单与画面标识：`render_video` / `render_storyboard` 支持 `compliance`，可烧录标识并生成成片 `.provenance.json`。
- HTTP 模式新增 Host 与 Origin 白名单、CORS 预检响应和 Docker Compose 环境变量。
- 新增 `render_video_task` MCP Tasks 异步入口，保留现有 jobId 轮询兼容路径。
- `render_video_task` 增加取消监听：`tasks/cancel` 通过 AbortSignal 转接到渲染的 `AbortController`，真正关闭浏览器、终止 ffmpeg 并清理帧序列，避免取消后继续占用资源。
- MCP Tasks 状态与结果改为磁盘持久化，重启后仍可查询、分页和取回终态结果。
- 新增生成式素材网关适配：`generate_asset` / `get_generation` 支持可灵、即梦或自定义 provider 标签，不内置第三方密钥或假官方端点。
- 新增 `import_generation` 闭环：可将已完成生成任务的全部成品导入受控素材目录，并为每份素材写 AI 来源 provenance。
- 新增 `publish_douyin` MCP 工具：默认检查登录或安全预演，只有显式授权才执行发布包和点击发布。
- `render_storyboard` 新增分镜级 `assetPath` / `assetFit`，可直接引用本地 jpg/png/webp/gif/mp4/webm/mov/mkv 素材画布。
- `doctor` 新增跨平台结构化修复指南：Windows/macOS/Linux 分别给出浏览器、FFmpeg、ffprobe 和 Node.js 的安装命令，不自动改系统环境。
- 新增 `render_template` 提示词模板：支持标题卡、新闻卡、倒计时、图表和名言五种结构化画布。

### 修复

- **安全**：素材下载改为逐跳校验重定向地址（`redirect:"manual"` + 每跳私网校验、最多 5 跳），堵住 302 跳转到 `127.0.0.1` / 云元数据地址绕过私网检查的 SSRF；生成式素材的提交与轮询同样加固。
- **安全**：`DiskTaskStore` 任务 ID 增加 `^[A-Za-z0-9_-]+$` 校验，堵住 `../../foo` 路径穿越读写工作目录外的 JSON。
- `render_video_task` 改为进程内调用渲染核心，移除 `spawn dist/index.js` 子进程自调用：不再依赖运行目录有编译产物；取消由事件驱动直接 abort 渲染，响应更快且真正终止。补 `idempotencyKey` 入参，避免幂等键退化为请求 ID 而跨进程误命中旧记录。
- 幂等落盘从 fire-and-forget 改为 `await` 并在失败时记录日志，避免幂等键静默丢失导致重试重复渲染；HTTP 服务增加每 6 小时定时清理过期任务与幂等键（原仅启动时清理）。
- 修正渲染耗时估算的分辨率比例方向：原用倒数 `1920*1080/pixels` 导致高分辩率被低估，改为按像素正比并以 1080p 为基准、乘 1.5 安全系数，非法尺寸按 1080p 兜底。
- HTTP 预览 Range 请求 `end` 超出文件大小时改为 clamp 到末尾，不再直接返回 416，修复播放器拖到尾部失败。
- 删除 `preview.ts` 中三元两分支相同的冗余代码。

## [0.12.2] - 2026-12-20

### 变更

- **发布改为走 GitHub Actions 并带 provenance**：新增 `.github/workflows/publish.yml`（tag 触发 / 手动触发、`id-token: write`、tag 与 `package.json` 版本一致性校验、build + lint + test + 入口冒烟全过才发布、发布后自动核对 `dist.attestations`）。
- 仓库由 private 转为 public —— npm 的 provenance 只对公开源码仓库生成，私有仓库发布会直接 422。
- README「发版」章节改写：推 tag 即发布，本地 `npm publish` 只作应急；补充 provenance 验证方式与 trusted publishing 的可选升级路径。

### 说明

- 认证仍用仓库 secret `NPM_TOKEN`（能跳过 2FA 的 automation token），签名由 Actions 的 OIDC token 提供；后续可切换到 trusted publishing 彻底免 token。
- 本版无功能变更。

## [0.12.1] - 2026-12-20

### 文档

- 新增本 CHANGELOG，补齐 0.1.0 → 0.12.0 的全部版本记录（含各版实测数字与踩过的坑）。
- README 顶部加入 CHANGELOG 入口；「发版」流程新增一步：发布前先把 `[Unreleased]` 落成 `[x.y.z] - 日期`。
- `package.json` 的 `files` 加入 `CHANGELOG.md`，随包分发。本版无代码变更。

## [0.12.0] - 2026-12-20

### 新增

- `render_video` / CLI 支持 **透明底视频**（`transparent` / `--transparent`）：输出 `.webm`，VP9 + `yuva420p`，可直接叠在实拍画面上。
  - 采集端：CDP 在**截图会话**上把默认背景色 alpha 置 0（`Emulation.setDefaultBackgroundColorOverride`），并用 CSS 压掉 `html/body/#__next/main` 的背景；帧强制 PNG（JPEG 无 alpha）。
  - 编码端：`libvpx-vp9 -pix_fmt yuva420p -b:v 0 -crf 28 -auto-alt-ref 0 -row-mt 1`；webm 不带 `-movflags +faststart`；有音频时改 `libopus 128k`（webm 不收 AAC）。
  - 透明底自动禁用分片（拼接会打断 alpha 链），`shards` 在 `transparent` 下收敛为 1。
- `render_video` / CLI 支持 **多比例一次出**（`sizes` / `--sizes`）：`vertical` / `square` / `landscape` / `portrait` 按数组顺序各渲一份，文件名带 `-<预设>` 后缀。
  - 每份按自身宽高重新排版字幕（字号、底边距随高度缩放）。
  - 回执返回多条 `resource_link`，任务记录新增 `outputPaths`；失败/取消时全部半成品一起清。
- `doctor` 新增「透明底编码器」检查（`libvpx-vp9` / `libopus`，缺了只报 ⚠️，不影响普通出片），本机现为 12 项。

### 变更

- `planShards` 之外新抽出 `planSizeTargets` / `resolveViewport` / `SIZE_PRESETS` 到 `src/render.ts`，MCP 与 CLI 共用一套比例逻辑。
- CLI 输出的 JSON 新增 `outputs`（每份的路径/尺寸/帧数/体积）与 `transparent` 字段。

### 修复

- 修复透明底第一版失效：背景色覆写发在一个用完即 detach 的 CDP 会话上时不生效，PNG 仍是不带 alpha 的 `rgb24`。改为在截图会话上发覆写后恢复正常。

### 测试

- 新增 4 个 `planSizeTargets` 用例（单份回退、顺序与 tag、空数组、预设宽高均为偶数），合计 **58 例 / 14 suite**。

### 实测

- 1080×1920 / 30 fps / 1 秒：采集帧 94.9% 全透明，成片 webm 解码后 94.6% 全透明；带音轨 `vp9 + opus 48 kHz`、响度 −16.8 dB。
- 三份比例各 60 帧，合计 30 s（同一时刻只渲一份）。

## [0.11.0] - 2026-12-20

### 新增

- **分片并行**（`shards` / `--shards`）：把总帧数切成 N 段连续区间，每段各起一个浏览器 + 一个 ffmpeg 管道（帧直接进 stdin），分段出好后无损拼接，最后统一混音。
  - 每片至少 60 帧（2 秒）才启分片，片数上限 4；与 `workers`、`keepFrames` 互斥。
  - 分片时字幕按时间窗切片（`prepareSubtitleFile` 的 `window`），跨片的一句能正确平移。

### 性能

- 1080×1920 / 30 fps / 8 核：15 秒 450 帧 46.2 s → 2 片 36.4 s（−21%）/ 3 片 **34.8 s（−25%）** / 4 片 41.5 s（−10%）；20 秒 600 帧 58.2 s → 46.4 s（−20%）。天花板 20–25%，做不到 1.5–2 倍。

### 测试

- 新增 `planShards` 切分用例（整除、除不尽、上限 4、片数不超过帧数）。

## [0.10.0] - 2026-12-20

### 新增

- **音频混音**：`buildAudioGraph` 纯函数拼装滤镜图，支持旁白淡入（默认 0.3 s）/ 淡出（0.5 s）、BGM 循环铺满、BGM ducking（旁白出现时压低 BGM）、`loudnorm` 响度归一到 −14 LUFS（可关）。
- 新增参数：`audioFadeIn` / `audioFadeOut` / `loudnorm` / `duckBgm` / `bgmVolume`（CLI 对应 `--audio-fade-in` / `--audio-fade-out` / `--loudnorm` / `--no-loudnorm` / `--no-duck` / `--bgm-volume`）。

### 修复

- ducking 第一版测不出效果：ffmpeg `sine` 源只有 1/8 振幅，输入太安静没触发阈值；顺带把 sidechain 阈值从 0.05 调到 0.02（≈−34 dBFS），ratio 6 / attack 20 / release 250。

### 实测

- 默认开场 −32.0 dB / 中段 −15.7 dB / 结尾 −29.4 dB，整片 **−14.0 LUFS**；全关对照 −48.8 dB 平坦、−46.7 LUFS；ducking 开 −16.4 dB vs 关 −14.9 dB。

## [0.9.0] - 2026-12-20

### 新增

- 单元测试（`node:test`，`tsconfig.test.json` 编到 `.test-build/`）+ ESLint flat config（type-aware 规则），CI 增加 `lint` 与 `test` 两步。
- `npm run typecheck` / `npm run lint` / `npm test` 三条本地检查命令。

### 文档

- README 增加「测试与代码检查」章节，写明 `node --test` 必须传 glob（传目录会 `MODULE_NOT_FOUND`）。

## [0.8.0] - 2026-12-20

### 新增

- **成片目录清理与配额**（`clean_renders` 工具 + `cleanup.ts`）：按「总配额」与「保留天数」两刀清理，另有「最新 N 个保护」与 dry-run 预演两道保险；只删本服务命名规则的文件，残留临时帧目录一并收拾但保留 `jobs/`。
- 环境变量：`VIDEO_MCP_OUTPUT_QUOTA_GB`（5）、`VIDEO_MCP_OUTPUT_KEEP_DAYS`（7）、`VIDEO_MCP_KEEP_LATEST`（10）。

## [0.7.0] - 2026-12-20

### 新增

- **边采边编**：单页面采集且不留帧时，截图直接写进 ffmpeg 的 stdin（`-f image2pipe -vcodec mjpeg`），采集与编码重叠。
- 截图改用 CDP `Page.captureScreenshot`（`optimizeForSpeed`），1080×1920 实测 95 ms/帧 → 74 ms/帧，画质差异在 0.01 MB 内。

### 性能

- 整体出片提速 3–15%（长片更明显）。

## [0.6.0] - 2026-12-20

### 新增

- **`doctor` 环境自检**（CLI `node dist/index.js doctor [--json]` + 同名 MCP 工具）：Node 版本、ffmpeg 可执行性与 5 个滤镜、编码器、ffprobe、Chrome、输出/临时目录可写与剩余空间、页面服务连通、并发上限、遗留任务记录条数；每项带修法提示。

## [0.5.0] - 2026-12-20

### 新增

- **音画自动对齐**：`durationSec` 省略且给了 `audioPath` 时，用 `probeMediaDuration` 读音轨容器头定片长（上限 180 s）；优先级为 显式时长 > 音轨真实时长 > 默认 6 秒。

## [0.4.0] - 2026-12-20

### 新增

- **并发上限**：`VIDEO_MCP_MAX_CONCURRENCY`（默认 1）控制同时运行的任务数，超出的排队并回报前面还有几个。
- **`cancel_render`**：取消排队中或正在跑的任务，关浏览器、清帧序列与半成品文件（实测中止 370 ms）。

## [0.3.0] - 2026-12-20

### 新增

- **分镜转场**：14 种转场（fade / dissolve / fadeblack / slideleft / wipeleft 等），视频链 `xfade`、音频链 `acrossfade`，时长自动从相邻两段各让出一半。

## [0.2.0] - 2026-12-20

### 新增

- **字幕烧录**：SRT / VTT → ASS，`subtitles`（内联文本）与 `subtitlesPath`（文件）两种入口；字号与底边距随画面高度缩放，花括号转义、`\N` 换行；分镜模式按段自动切片。
- **抽帧**：`extract_frames` 工具按时间点从成片导出 PNG/JPG（做封面、核画面）；CLI 增加 `poster`。

## [0.1.1] - 2026-12-20

### 修复

- 渲染失败/取消时清理帧目录，不再留几百 MB 中间帧。
- 分镜参数校验失败改为返回 `isError`，而不是让调用方拿到一段看似正常的结果。
- 进度通知严格按规范：只有客户端在 `_meta.progressToken` 里要了才发。
- 任务记录落盘（`workDir/jobs/<id>.json`），进程重启或客户端重连后 `get_render` 仍能查到成片。
- 成片 `file://` URI 正确转义（路径含空格/中文不再拼坏）。

### 变更

- `VERSION` 改为从 `package.json` 读取，避免版本号两处不一致。

## [0.1.0] - 2026-12-19

首个公开版本（npm public）。

### 新增

- MCP 服务（stdio）：`check_dev_server`、`render_video`、`render_storyboard`、`render_still`、`get_render`、`list_renders`。
- 逐帧渲染：Playwright 驱动本机 Chrome 定位动画（`window.__seek(tMs)` / CSS 动画 / `<video>`），逐帧 JPEG 截图，ffmpeg 编码 H.264 MP4，可混入整轨音频。
- 分镜批量：多段渲染后自动拼接成一条长片。
- 命令行出片入口（`render` / `still`），供计划任务使用。
- 提示词模板（客户端里打 `/` 即可），示例 `examples/inline-motion.html`、`examples/storyboard-30s.json`。
- Next.js 画布 `site/`（示例页 `/render/demo`）随包提供。

### 文档

- 安装（npm / OpenClaw WSL）、客户端配置、环境变量、目录清理、实测性能。

## 0.1.0 之前（2026-12-18 ~ 12-19，内部迭代）

- 项目由「机枢日报」视频流水线拆分而来，先叫 `nextjs-video-mcp`，后统一命名为 `mcp-video`；日报相关流水线已迁出到独立仓库，本仓库只保留通用渲染能力。
- 期间踩过并修掉的坑：出片前预热页面、退出码 3 自动重试、子进程输出强制 UTF-8、BGM 前段听不见（`dynaudnorm`）、CI 与 self-hosted runner 搭建。

[Unreleased]: https://github.com/dao-ai/mcp-video/compare/v0.14.0...HEAD
[0.14.0]: https://github.com/dao-ai/mcp-video/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/dao-ai/mcp-video/compare/v0.12.2...v0.13.0
[0.12.2]: https://github.com/dao-ai/mcp-video/compare/v0.12.1...v0.12.2
[0.12.1]: https://github.com/dao-ai/mcp-video/compare/v0.12.0...v0.12.1
[0.12.0]: https://github.com/dao-ai/mcp-video/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/dao-ai/mcp-video/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/dao-ai/mcp-video/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/dao-ai/mcp-video/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/dao-ai/mcp-video/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/dao-ai/mcp-video/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/dao-ai/mcp-video/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/dao-ai/mcp-video/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/dao-ai/mcp-video/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/dao-ai/mcp-video/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/dao-ai/mcp-video/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/dao-ai/mcp-video/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/dao-ai/mcp-video/releases/tag/v0.1.0
