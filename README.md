# mcp-video

![CI](https://github.com/dao-ai/mcp-video/actions/workflows/ci.yml/badge.svg)

把 **Next.js 页面当画布出视频** 的 MCP 服务。智能体（Claude Code / Cursor / 任何支持 MCP 的客户端）调用工具，服务用真实 Chrome 逐帧定位动画并截图，再用 ffmpeg 编码成 H.264 MP4。

独立项目，不绑定某个仓库：渲染目标是任意跑得起来的 Next.js 站点（默认 `http://localhost:3000`），也可以直接喂 URL 或内联 HTML。

不是录屏：每一帧都把页面时钟拨到确定时刻再截图，所以**不卡、不掉帧、可复现**，同一份页面渲染两次结果完全一致。

版本变更见 [CHANGELOG.md](./CHANGELOG.md)。

## 安装（npm）

```bash
npx @dao-ai/mcp-video            # 直接跑 MCP 服务（stdio）
npm i -g @dao-ai/mcp-video       # 或全局装，拿到 mcp-video 命令
```

前提：本机有 **Chrome / Chromium** 和 **ffmpeg**（服务不下载浏览器，用你系统里的）。

客户端里加一条 stdio 配置即可（Claude Code 写进 `.mcp.json`，Cursor 写进 `~/.cursor/mcp.json`）：

```json
{
  "mcpServers": {
    "mcp-video": {
      "command": "npx",
      "args": ["-y", "@dao-ai/mcp-video"],
      "env": {
        "VIDEO_MCP_OUTPUT_DIR": "/path/to/renders"
      }
    }
  }
}
```

不想跑 Next.js 项目时，`render_video` 直接传 `html` 就能出片；要完整画布，把包里的 `site/` 拷出来 `npm install && npm run dev`。

不想走 MCP 时也有命令行：

```bash
npx @dao-ai/mcp-video render --page /render/demo --duration 8 --size vertical --name demo
npx @dao-ai/mcp-video still  --page /render/demo --at 1.5 --name cover
```

### Docker 部署

```bash
set VIDEO_MCP_HTTP_TOKEN=<至少16位随机令牌>
npm run docker:up
```

PowerShell 下可用：

```powershell
$env:VIDEO_MCP_HTTP_TOKEN="至少16位随机令牌"
npm run docker:up
```

容器入口是 `http://127.0.0.1:3001/mcp`，健康检查是 `/health`，成片和任务记录保存在 `mcp-video-data` 卷。

### Streamable HTTP（远程客户端）

本地开发默认仍使用 stdio。需要让手机、云主机或其他远程 MCP 客户端连接时：

```bash
node dist/index.js --http --host 127.0.0.1 --port 3001 --token "<至少16位随机令牌>"
```

服务入口是 `http://127.0.0.1:3001/mcp`，健康检查是 `/health`。所有 `/mcp` 请求必须携带：

```text
Authorization: Bearer <令牌>
```

成片预览入口：`/preview/<jobId>`，同一任务的多比例成片可在页面内切换。媒体由 `/assets/<jobId>/<文件名>` 提供，并使用相同 Bearer 鉴权和 HTTP Range 播放。

导出前的源页面预览入口：`/scene/<previewId>`（`preview_scene` 工具生成）。页面按目标画幅框住画面，拖时间轴调用页面 `window.__seek(tMs)` 逐帧定位；内联 / 本地文件由同源 `/scene/<previewId>/page` 下发。预览链接可直接带 `?token=<令牌>` 在浏览器打开（与 Bearer 等效校验），无需手动填请求头；会话约 30 分钟过期，落地的临时 HTML 自动清理。

外部 http(s) 站点默认走**场景子域名同源代理**：打开 `/scene/<previewId>` 会 302 到 `http://<previewId>.scene.localhost:<端口>/__preview`，页面本身在 `<previewId>.scene.localhost:<端口>` 上按**原站路径**透传（`/render/demo` 还是 `/render/demo`），因此与预览壳同源、能直接调 `window.__seek`，同时保留原站的客户端路由（子路径改写在 Next dev 下会破坏 hydration，故不采用）。HMR 的 WebSocket 也一并转发。`*.localhost` 由浏览器自身解析到回环地址；需要给远程客户端用时把域名换成自有域名并自行解析。设置 `VIDEO_MCP_SCENE_PROXY=0` 可关闭代理，外部站点退回「与预览页跨源」。

代理的适用边界（本地开发够用，做公网服务前要补齐）：

- **`*.localhost` 只在「浏览器 + 同一台机器」成立**。手机、云主机、别人电脑上的浏览器访问 `<id>.scene.localhost` 会解析到自己身上，预览打不开。这类场景请直接访问内联 HTML / `file:///` 场景，或把服务放到自有域名下（届时需要把 `<id>.scene.localhost` 换成对应域名的子域解析）。
- **只接管相对路径请求**。页面里写死绝对地址的资源或接口（如 `http://localhost:4000/api/...`）仍直连源站，跨源时会被 CORS 挡；改写 HTML 里的绝对地址会重新踩 hydration 的坑，因此不提供。
- **不做限流**。一次页面加载会有几十个子请求，逐条计数会把正常预览打成 429，所以场景子域名分支不参与限流，也不走 `VIDEO_MCP_HTTP_ALLOWED_HOSTS` 白名单；它只服务已登记的会话（`previewId` 是随机 UUID），预览会话 30 分钟自然过期。
- **不转发令牌**。`authorization` 头被剥离，`referer` 改写成源站自身，浏览器 `cookie` 仍按原样转发给源站（同机本地使用可接受，放到公网前请自行评估）。

预览状态栏会区分四种情况，不再一律说「页面未暴露 `__seek`」：

| 状态 | 判定 | 时间轴行为 |
| --- | --- | --- |
| 可逐帧定位 | 同源，且页面有 `window.__seek(tMs)` | 拖动即驱动页面画面 |
| 页面未暴露 `__seek` | 同源，但页面没有 `__seek` | 只改时钟，画面按页面自身动画播放 |
| 与预览页跨源 | iframe 指向另一个源（如关掉代理后的 `http://localhost:3100` 的 Next dev server，而预览壳在 `127.0.0.1:3011`） | 浏览器禁止读 iframe 内部，只改时钟 |
| `__seek` 调用报错 | 有 `__seek`，但调用抛出异常 | 只改时钟，需要检查页面实现 |

页面 `load` 到 `__seek` 挂上之间（客户端组件要等 hydration + `useEffect`）状态栏先保持探测中，4 秒内没出现才判定「未暴露」，避免 hydration 慢时误报。

跨源是浏览器的同源策略，不是页面写错了：默认的代理已覆盖 http(s) 站点；确实跨源时改用内联 HTML、`file:///` 本地文件，或自行把页面和预览壳放到同一源。

HTTP 模式每个客户端会话各有一套 server + transport（按 `mcp-session-id` 分桶），客户端进程重启后直接重连即可，不必重启服务；客户端异常退出不发 `DELETE` 的会话会按空闲时长回收。

> **适用形态**：`preview_scene` 工具、`/scene/<id>` 源页面预览和 `/preview/<jobId>` 成片预览都挂在常驻 HTTP 服务上，**仅 MCP / HTTP 形态可用**。纯命令行（`render` / `still` / `poster` 等一次性 CLI 进程）没有对应的预览子命令；CLI 链路核对画面用 `still` 出某一时刻的静帧 PNG/JPG。

支持 MCP Apps 的客户端会收到 `_meta.ui.resourceUri`，并读取 `ui://mcp-video/preview/<jobId>` 的 HTML 资源直接在对话中展示资产状态；不支持 MCP Apps 的客户端仍可使用 HTTP `/preview/<jobId>`。

也可使用 `VIDEO_MCP_HTTP_HOST`、`VIDEO_MCP_HTTP_PORT` 和 `VIDEO_MCP_HTTP_TOKEN` 环境变量。生产部署应只监听受信网络或放在 TLS 反向代理后，未配置至少 16 位令牌时 HTTP 模式不会启动。

可选白名单：

```text
VIDEO_MCP_HTTP_ALLOWED_HOSTS=localhost,127.0.0.1,example.com
VIDEO_MCP_HTTP_ALLOWED_ORIGINS=https://app.example.com,https://studio.example.com
```

未设置主机白名单时允许任意 Host；未设置来源白名单时浏览器跨域来源会被拒绝。设置 `*` 可允许任意来源，仅建议用于受控开发环境。

## 环境自检（`doctor`）

换新机器、或者出片报错时先跑这个，别等渲染到一半才发现缺 ffmpeg 或者盘写不进去：

```powershell
node dist/index.js doctor          # 人读报告
node dist/index.js doctor --json   # 机器可读，退出码：有 ❌ 为 1
```

MCP 客户端里也有同名工具 `doctor`，一句「先自检环境」就能让它跑。

`doctor` 会根据 Windows、macOS 或 Linux 给出对应修复命令（winget/choco、brew、apt），只展示不自动执行；JSON 报告包含 `setup` 字段，脚本可直接读取。

它逐项实测并给出修法：

- **Node.js** 版本是否 ≥ 20
- **ffmpeg** 能否执行、版本行是否正常；`subtitles` / `ass` / `xfade` / `acrossfade` / `amix` 五个滤镜在不在（缺 `subtitles` 只是字幕烧录不可用，属于 ⚠️；缺 `xfade` 则转场直接不可用，属于 ❌）；`libx264` / `aac` 编码器；透明底要用的 `libvpx-vp9` / `libopus`（缺了只是 ⚠️，不渲透明底不影响）
- **ffprobe** 在不在（本服务不依赖它，缺了只是 ⚠️）
- **浏览器**能否找到 Chrome/Edge
- **成片输出目录、临时帧目录**能否真的写进去（临时写一个探针文件再删），以及剩余磁盘空间（< 2 GB 报 ⚠️）
- **页面服务**能否连上（`VIDEO_MCP_BASE_URL`）；只出内联 HTML 时连不上也只是 ⚠️
- **并发上限**取值是否合法（`abc` 这种会被当成 1，提示你改）
- **遗留任务记录**条数与最老记录天数（14 天前的会在启动时自动清理）

## 工作原理

```
智能体 → MCP 工具(render_video) → Playwright 驱动本机 Chrome
                                     ├─ 定位动画：window.__seek(tMs) / CSS 动画 / <video>
                                     ├─ 逐帧 JPEG 截图（帧号 000001.jpg …）
                                     └─ ffmpeg 编码 → H.264 MP4（可混音轨）／transparent 时 VP9 alpha webm
```

## 工具

| 工具 | 作用 |
| --- | --- |
| `check_dev_server` | 出片前确认页面服务在跑（自动读 `.next/dev/lock` 找端口）并做一次编译预检，返回状态、编译问题与建议 |
| `preview_scene` | 导出前 Web 预览源页面：按目标画幅框住画面，拖时间轴调 `window.__seek` 逐帧定位；不采集帧、不编码，满意后再出片 |
| `render_still` | 截某一时刻的单帧 PNG，用来跟用户确认构图 |
| `render_video` | 渲染成片。长视频先返回 `jobId`，避免客户端超时 |
| `render_storyboard` | 分镜批量：多段渲染 + 自动拼接成一条长片 |
| `extract_frames` | 从成片里按时间点抽帧出 PNG/JPG，做封面或核对画面 |
| `get_render` | 按 `jobId` 查进度 / 取成片 |
| `cancel_render` | 取消排队中或正在跑的渲染，清理中间产物 |
| `doctor` | 环境自检：ffmpeg 滤镜/编码器、浏览器、目录可写与空间、页面服务 |
| `clean_renders` | 按配额/保留天数清旧成片与残留临时目录（可 dryRun 预演） |
| `list_renders` | 列出输出目录里的成片与静帧 |
| `import_asset` | 下载公开图片/视频素材到受控目录，可直接用于分镜 `assetPath` |
| `render_video_task` | MCP Tasks 异步短片入口；支持 tasks/get、tasks/result 和 tasks/cancel |
| `generate_asset` | 提交可灵、即梦或自定义生成网关任务 |
| `get_generation` | 查询生成任务状态和成品 URL |
| `import_generation` | 将已完成生成任务的全部成品导入受控素材目录，并写来源 provenance |
| `publish_douyin` | 棉麻抖音发布；默认只检查登录，只有显式 `publish=true` 才点击发布 |

`tasks/cancel` 通过 AbortSignal 转接到渲染的 `AbortController`，真正关闭浏览器、终止 ffmpeg 并清理帧序列（进程内调用，不再依赖子进程）；取消状态不会再被后台完成结果覆盖。Tasks 状态和结果现在落盘到 `VIDEO_MCP_WORK_DIR/mcp-tasks`；重启后仍可查询和取回状态。运行中断任务仍应使用现有任务落盘与 `resume_render` 恢复成片。
| `render_video` / `render_storyboard` 的 `compliance` 参数 | 烧录 AI 生成标识，并生成 `.provenance.json` 来源清单 |

渲染预算：

- `render_video` 和 `render_storyboard` 支持 `dryRun=true`，只返回帧数、预计成片大小、临时磁盘和预计耗时，不创建任务
- 使用 `budgetBytes` / `budgetSeconds` 可限制单次请求；也可用 `VIDEO_MCP_BUDGET_BYTES` / `VIDEO_MCP_BUDGET_SECONDS` 设置全局兜底
- CLI 可用 `--dry-run`、`--budget-bytes` 和 `--budget-seconds`

资产复刻：

- `get_render` 完成后会返回任务的原始 `params` 与 `rerenderRecipe`
- `list_renders({ includeParams: true })` 会在结构化结果里为每个成片关联 `jobId`、原始参数和复刻 recipe
- recipe 中会移除 `idempotencyKey` 和 `waitSec`，避免把重试等待或幂等键带进新版本
- `rerender_asset({ jobId, overrides, dryRun })` 可按已完成任务提交新渲染或只做 dryRun 预估
- `resume_render({ jobId, overrides })` 可恢复服务重启后标记为 `interrupted` 的任务；会重新提交原参数，不复用失效进程

### 渲染重试幂等

`render_video` 和 `render_storyboard` 支持 `idempotencyKey`：

```jsonc
{
  "idempotencyKey": "weekly-news-2026-12-20",
  "page": "/render/demo",
  "durationSec": 8
}
```

相同键和参数的重试会复用原任务，不再重复渲染；超时等待不同、改变渲染参数或更换工具不会影响幂等。未传键时，服务也会使用 MCP 请求的 `_meta.requestId` 做相同去重。键记录保留 14 天。

### 提示词模板（客户端里打 `/` 就有）

| 模板 | 用途 | 参数 |
| --- | --- | --- |
| `vertical_video` | 一句话出竖版短视频，自动走「静帧确认 → 出片」 | `topic`、`seconds` |
| `storyboard_from_script` | 文案自动拆分镜，一次调用出长片 | `script`、`page` |
| `render_template` | 标题卡、新闻卡、倒计时、图表或名言模板 | `template`、`title`、`subtitle`、`items`、`accent`、`durationSec`、`size` |
| `quick_motion_html` | 不改项目，现场写 HTML 动画出片 | `idea` |

生成网关环境变量：

```text
VIDEO_MCP_GENERATOR_URL=https://api.example.com/generations
VIDEO_MCP_GENERATOR_STATUS_URL=https://api.example.com/generations/{taskId}
VIDEO_MCP_GENERATOR_API_KEY=<密钥>
VIDEO_MCP_GENERATOR_AUTH_HEADER=Authorization
VIDEO_MCP_GENERATOR_ALLOW_PRIVATE=0
```

服务不内置可灵、即梦或第三方秘钥；`provider` 只作为 provider 名称。提交和轮询请求由通用 JSON 接口适配，需由部署方提供真实网关地址。

模板的作用是把「先静帧确认、别乱改项目、超时用 jobId 轮询」这些约定固化给智能体，省掉一遍遍口头叮嘱。客户端的 `/` 菜单里看不到时，照 [docs/mcp-usage.md](docs/mcp-usage.md) 第三节的句子直接粘一样管用。

### 分镜批量 `render_storyboard`

两种用法：

```jsonc
// ① 同一个页面续切：只给全局 page，各段只给时长，第 N 段自动从累计时长处接着渲
{
  "page": "/render/demo",
  "segments": [{ "durationSec": 10, "note": "开场" }, { "durationSec": 10 }, { "durationSec": 10 }]
}

// ② 多页拼装：每段各自给 page 或 html
{
  "segments": [
    { "page": "/render/title", "durationSec": 3, "audioPath": "E:\\audio\\a.mp3" },
    { "page": "/render/body", "durationSec": 8 },
    { "html": "<div style='...'>尾板</div>", "durationSec": 2 }
  ]
}

// ④ 本地生成式素材：图片和视频可直接作为分镜画布
{
  "segments": [
    { "assetPath": "E:\\media\\cover.png", "assetFit": "cover", "durationSec": 3 },
    { "assetPath": "E:\\media\\clip.mp4", "assetFit": "contain", "durationSec": 8 }
  ]
}

// ③ 带转场：段间淡入淡出，总时长按接缝数自动缩短
{
  "page": "/render/demo",
  "segments": [{ "durationSec": 5 }, { "durationSec": 5 }, { "durationSec": 4 }],
  "transition": "fade",
  "transitionSec": 0.6
}
```

- 任一段带 `audioPath` 时，其余段自动补**等长静音**，保证拼接后音轨一致
- 各段统一重编码为 **48 kHz / 立体声 AAC**，避免采样率不一致导致拼接时长漂移（踩过：44.1k 与 48k 混拼，4 秒片变 4.38 秒）
- 拼接优先 `-c copy` 无损，失败自动回退重编码
- 各段视频参数必须一致（同分辨率、同帧率、同编码），工具内部已统一
- 顶层给一份**整片字幕**时，按各段时长自动切片后分别烧录（时间轴按全片计，不用自己算）
- 段间可加**转场**：`transition` + `transitionSec`，默认硬切

### 转场

```jsonc
{ "page": "/render/demo", "segments": [{ "durationSec": 5 }, { "durationSec": 5 }], "transition": "fade", "transitionSec": 0.6 }
```

- 类型：`fade`（最稳）、`dissolve`、`fadeblack` / `fadewhite`（章节切换）、`slideleft/right/up/down`、`wipeleft`、`circleopen`、`pixelize`、`zoomin`、`hblur`、`smoothleft`
- 视频用 `xfade` 链式叠加，音频用 `acrossfade` 同步交叉淡化，**音画不会错位**
- 总时长 = Σ段长 − (段数−1) × 转场时长；`transitionSec` 默认 0.6，超过最短段的 80% 会被自动夹住
- 代价：转场要重编码全片（`concat -c copy` 的无损路径用不了），30 秒片大约多花十几秒
- 每段先归一到同尺寸/同像素格式/同时间基再叠加，所以不同页、不同内联 HTML 混拼也能用

`render_video` 主要参数：

- `page` / `html`：二选一。`page` 可传 `/render/demo` 这样的路由，也可传完整 URL 或 `file://`
- `size`：`vertical`(1080×1920) / `square`(1080×1080) / `landscape`(1920×1080) / `portrait`(1080×1350)，也可用 `width`+`height` 自定义
- `durationSec`（默认 6）、`fps`（默认 30）、`startOffsetSec`（从动画第几秒开拍）
- `audioPath` + `audioVolume`：混入音轨
- `audioTracks`：附加音轨按片内绝对秒定位，最多 16 条
- `pageAudio`（+ `pageAudioVolume`）：把页面里 **Web Audio 代码合成**的声音导出成音轨（见下节）
- `subtitles` / `subtitlesPath`：字幕（SRT/WebVTT 文本或文件），直接烧进画面；`.ass` 原样使用
- `subtitleFont`：字幕字体名，默认按系统挑中文字体
- `crf`（默认 18，越小越清晰）、`workers`（默认 1，本机实测并行反而慢）
- `waitSelector` / `hideSelectors`：等元素就绪 / 隐藏元素
- `waitSec`（默认 40）：同步等待上限，超时先返回 `jobId`
- `keepFrames`：保留中间帧便于排查

附加音轨示例：

```jsonc
{
  "html": "<div>定时音效示例</div>",
  "durationSec": 10,
  "audioTracks": [
    { "path": "E:\\audio\\开场音效.mp3", "atSec": 0.5, "volume": 0.8 },
    { "path": "E:\\audio\\转场音效.wav", "atSec": 4.2, "fadeInSec": 0.1, "fadeOutSec": 0.3 }
  ]
}
```

### 字幕

```jsonc
{
  "html": "<div>…</div>",
  "durationSec": 8,
  "subtitles": "1\n00:00:00,500 --> 00:00:02,800\n第一句\n\n2\n00:00:03,000 --> 00:00:06,500\n第二句"
}
```

- 支持 **SRT / WebVTT**；已经是 `.ass` 的话原样烧录，保留你自己的样式
- 默认样式按视频高度算：白字黑边、底部居中、距底 14%（避开抖音底部文案区），竖版片不用手调
- 内部做法是先把 SRT 转成带 `PlayRes` 的 ASS 再交给 ffmpeg 的 `subtitles` 滤镜，不存在"字号太小/贴边"的老问题
- 需要 libass：`ffmpeg -filters | findstr subtitles` 能查到 `subtitles` 就可用

## 抽帧做封面

不出片也能从已有成片里抠画面，纯 ffmpeg、秒级：

```
extract_frames { "videoPath": "E:\\ai\\mcp-video\\renders\\demo.mp4", "atSec": [0.5, 3], "format": "jpg" }
```

`videoPath` 省略时按 `jobId` 找，再省略就取输出目录里最新的 mp4。命令行等价写法：

```powershell
node dist/index.js poster --at 3 --format jpg --name cover
```

## 音画自动对齐（片长=音轨真实时长）

配音片最常见的事故是「声音 6.3 秒，画面写了 6 秒」，成片末尾被 `-shortest` 截掉半句，或者画面多停 2 秒。现在只要**别传 `durationSec`**，片长自动取音轨真实时长：

```jsonc
// 单段：3.3 秒的配音 → 成片 3.300 秒，音轨一帧不剪
{ "html": "…", "audioPath": "E:\\vo\\开场.m4a" }

// 分镜：每段只给自己那一段配音，长度各自对齐，累计与字幕切片自动跟着走
{
  "transition": "fade", "transitionSec": 0.5,
  "segments": [
    { "note": "开场", "audioPath": "E:\\vo\\1.m4a" },
    { "note": "中段", "audioPath": "E:\\vo\\2.m4a" },
    { "note": "收尾", "audioPath": "E:\\vo\\3.m4a" }
  ]
}
```

- 时长只读容器头的 `Duration`，几十毫秒返回，不解码音频；`mp3 / m4a / wav / aac / flac` 都行
- 优先级：**显式 `durationSec` > 音轨时长 > 默认 6 秒**。想故意留白就在 `durationSec` 里写个大一点的数
- 分镜里某段没给 `durationSec` 又没给 `audioPath` 时，会直接报错指出「第几段」，不会猜一个长度糊过去
- 有转场时总时长仍是 `Σ段长 −(段数−1)×转场时长`，回执里按真实时长算好给你
- 命令行：`--duration audio`（或干脆不写 `--duration`，只给 `--audio`）

实测：3.3s / 2.1s / 4.4s 三条音轨，单段成片 3.300s；三段 + fade 0.5s 成片 8.800s（理论值 8.800s），差值 0.000s。

## 音频混音（淡入淡出 / ducking / 响度归一化）

成片的音频不是「贴上去就完事」：开头要淡进来、结尾要淡出去、有旁白时 BGM 必须自己让位、整条音轨的响度要跟平台对齐。这些现在都是默认行为，一条参数不写也对：

| 参数 | 默认 | 作用 |
| --- | --- | --- |
| `audioFadeIn` | 0.3 | 开场淡入秒数，0 关闭 |
| `audioFadeOut` | 0.5 | 结尾淡出秒数，0 关闭；起点按片长倒推 |
| `bgmVolume` | 0.25 | BGM 线性增益（比人声低约 11 dB） |
| `duckBgm` | true | 人声出现时用 `sidechaincompress` 自动压低 BGM，人声一停就松开 |
| `loudnorm` | -14 | 响度归一化目标 LUFS（抖音/B站/YouTube 都是这个量级），`false` 关闭 |

```jsonc
{ "html": "…", "audioPath": "E:\\vo\\口播.m4a", "bgmPath": "E:\\bgm\\轻快.mp3" }
// 关掉全部音频处理（做素材对比时用）
{ "html": "…", "audioPath": "…", "loudnorm": false, "audioFadeIn": 0, "audioFadeOut": 0, "duckBgm": false }
```

实现上的几个约定：

- 滤镜图由 `src/audio.ts` 的 `buildAudioGraph` 纯函数拼装，**边采边编**与**两段式编码**共用同一套输入索引：视频恒为 0 路，旁白 1 路，BGM 2 路（没有旁白时 BGM 占 1 路）。
- BGM 是 `-stream_loop -1` 的无限输入，混完靠 `-shortest` 收尾，短 BGM 自动循环铺满全片。
- `loudnorm` 是单遍动态模式，内部会升到 192 kHz，所以图里紧跟一次 `aresample=48000`，不会把采样率写坏。
- **分镜模式逐段不做淡入淡出和归一化**（每段各淡一下，成片会一段一顿；逐段归一化会让音量段间跳变）。整片音轨模式（`segments` 都不带音轨、只在顶层给 `audioPath`）会先拼完再统一做，淡出起点直接量拼好的成片时长，转场吃掉的那点时间也算得准。
- 命令行：`--audio-fade-in --audio-fade-out --no-duck --loudnorm -16 --no-loudnorm`。

实测（内联 HTML 4 秒片，旁白 −30 dBFS 的 440 Hz 正弦 + 1.5 秒循环 BGM）：

| 场景 | 开场 0.08s | 中段 | 结尾 0.1s | 整片积分响度 |
| --- | --- | --- | --- | --- |
| 默认（0.3 淡入 / 0.5 淡出 / duck / −14 LUFS） | −32.0 dB | −15.7 dB | −29.4 dB | **−14.0 LUFS** |
| 全部关掉（对照） | −48.8 dB | −48.8 dB | −48.8 dB | −46.7 LUFS |

分镜 2 段 + 整片音轨走 `muxAudio` 路径：成片 3.00 s，积分响度 −13.5 LUFS（含淡入淡出的能量损失），首段起点 −31.7 dB 确认淡入生效。ducking 单独对照（人声与 BGM 同时在场）：开 duck 总电平 −16.4 dB，关掉 −14.9 dB，BGM 确实被压下去约 3 dB 以上。

## 导出页面里的声音（Web Audio 代码合成）

动画页自己用 `AudioContext` 合成的音效（滴答声、卡点音、氛围铺底），可以跟着画面一起进成片 —— 不用录、不用另存文件，加一个开关就行：

```jsonc
// render_video
{ "page": "/render/demo", "durationSec": 6, "pageAudio": true }

// 命令行
// node dist/index.js render --page /render/demo --duration 6 --page-audio
```

原理不是"录制"，而是**换时钟**：开拍前注入一段脚本，把页面的 `new AudioContext()` 换成等长的 `OfflineAudioContext`，并让它的 `currentTime` 跟着我们的拍摄时间轴走。页面照原样建节点、照原样 `osc.start(ctx.currentTime + 0.25)`，全部落在同一条离线时间轴上；拍完 `startRendering()` 一次渲出来。所以：

- **采样级对齐**：没有录制漂移，`startOffsetSec` 从动画第 2 秒开拍，声音就从第 2 秒开始；
- **不需要用户手势**：`OfflineAudioContext` 不受自动播放策略限制，headless 里没有声卡也照跑；
- **片长自动**：不传 `durationSec` 且页面声明了 `window.__meta.durationSec` 时按页面时长出片；
- **混音照常**：没给 `audioPath` 时它就是主音轨；给了 `audioPath` 时它降级成 0 秒起播的附加轨道，用 `pageAudioVolume` 调音量，`bgmPath` / ducking / −14 LUFS 归一化全部继续生效。

```jsonc
// 页面音效 + 旁白 + BGM 三条一起混
{ "page": "/render/demo", "audioPath": "E:\\vo\\口播.m4a", "pageAudio": true, "pageAudioVolume": 0.6, "bgmPath": "E:\\bgm\\轻快.mp3" }

// 分镜：每段各自导自己的页面音效（段长必须显式给）
{ "segments": [ { "durationSec": 3, "pageAudio": true }, { "durationSec": 4, "pageAudio": true } ] }
```

边界（都是有意为之，不硬凑）：

- 页面里 `<audio>` / `new Audio()` **播的文件**不在拦截范围 —— 那是素材不是合成，直接把同一个文件路径传给 `audioPath` 更准更快；
- 页面若用 `performance.now()` 而不是 `ctx.currentTime` 来排音，节拍会跟着我们喂的虚拟时钟走，可能同一声被叠两次；改成 `ctx.currentTime` 就干净了；
- `createMediaStreamDestination()` 拿到的是空壳（离线上下文没有真实流）；
- 抓取要多开一次浏览器，30 fps 的 6 秒片实测约 +2~3 秒；长片步进会抽稀到 1200 步以内。

实测（`test/pages/page-audio.html`，每 0.5 秒一声 660 Hz beep）：

| 用例 | 结果 |
| --- | --- |
| `--page-audio` 6 秒片 | 音轨 6.000 s，beep 落在 0.25 s / 0.75 s，间隙 −90 dB |
| `--start-offset 2 --duration 2` | 窗口对到页面第 2~4 秒，beep 落在片内 0.25 s / 0.75 s |
| 分镜 2 段 + fade 0.5 s | 成片 3.50 s（2+2−0.5），音轨连续，−6.1 dBFS |

自检脚本：`npm run build && node test/page-audio.mjs`（库级）、`node test/page-audio-render.mjs`（工具级）、`node test/page-audio-storyboard.mjs`（分镜级）。

## 并发与取消

- **默认同时只跑 1 个任务**：逐帧截图和编码都是整机 CPU，两个并行只会互相拖慢（README 开头的性能表就是这么测出来的）。后提交的任务进队列，回执里直接告诉你「前面还有 N 个任务」。
- 确实要并行，用 `VIDEO_MCP_MAX_CONCURRENCY=2` 提高上限。这是**任务级**并发，跟单个任务内部的 `shards`（帧分片并行）是两码事：任务级并行在 8 核机上通常只会互相拖慢，帧分片才是实测有收益的做法。
- **`cancel_render { jobId }`**：排队中的从队列直接剔除；在跑的会关掉浏览器、杀掉 ffmpeg，并清理帧序列与半成品文件，名额立刻释放给下一个。实测中止一个跑了 3 秒的 20 秒片耗时约 **370ms**。
- 任务状态：`queued` / `running` / `done` / `cancelled` / `error`，都能用 `get_render` 查；取消**不会**删除已完成的成片。

## 场景页面的写法

页面放在 `src/app/render/<场景>/page.tsx`，必须是客户端组件，并暴露一个全局时钟：

```tsx
"use client";
import { useEffect, useState } from "react";

const DURATION_MS = 6000;

export default function Page() {
  const [t, setT] = useState(0);

  useEffect(() => {
    let playing = true;
    let raf = 0;
    const started = performance.now();

    // 关键：MCP 通过这个函数把动画拨到任意时刻
    (window as any).__seek = (ms: number) => {
      playing = false;
      cancelAnimationFrame(raf);
      setT(ms);
    };

    // 浏览器里直接打开时自动播放，方便预览
    const loop = (now: number) => {
      if (!playing) return;
      setT((now - started) % DURATION_MS);
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => { playing = false; cancelAnimationFrame(raf); };
  }, []);

  const p = t / DURATION_MS;
  return <div style={{ opacity: p, transform: `translateY(${(1 - p) * 40}px)` }}>画面内容</div>;
}
```

三条硬规矩：

1. **所有画面状态都由 `t` 纯函数推导**，不要用 `setTimeout` / `Date.now()` / `Math.random()` 驱动视觉。
2. 随机值用固定种子哈希，保证每次渲染一致。
3. 页面不定义 `__seek` 也能出片，服务会自动定位 CSS 动画与 `<video>` 时间轴，但可控性差。

参考实现：`src/app/render/demo/page.tsx`。

## 快速开始

```powershell
# 1. 装依赖 + 编译 MCP 服务（改过 src 后都要重新 build）
cd E:\ai\mcp-video
npm install
npm run build
npm run site:install        # 首次：装 site/ 里 Next.js 画布的依赖

# 2. 另一个终端起画布（3000 端口）
npm run site

# 3. 自测（真起一个 MCP 客户端，跑通全链路）
npm run e2e
```

画布在 `site/`（Next.js 应用，示例页 `/render/demo`），渲染引擎是仓库根的 MCP，只提供通用渲染能力。

成片默认在 `E:\ai\mcp-video\renders\`。

## 命令行出片（给计划任务用）

MCP 是 stdio 服务，计划任务没有 MCP 客户端。所以同一份代码留了一条一次性命令：

```powershell
node dist/index.js render --page /render/demo --duration 8 --fps 30 --size vertical --name demo-2026-12-19
node dist/index.js still  --page /render/demo --at 1.5 --name cover     # 出静帧
```

`--duration auto` 会先打开页面读它自己声明的 `window.__meta.durationSec`，让页面成为时长的唯一真相；命令结束打印一段 JSON（`output / frames / sizeBytes / elapsedSec`）。参数：`--page --duration --fps --size --sizes --transparent --name --out-dir --crf --audio --volume --bgm --bgm-volume --subtitles --subtitle-font --wait-selector --workers --shards --frame-sync --keep-frames`。`--bgm` 传一条音乐文件即可循环铺满全片，和 `--audio` 混成一条音轨（默认增益 0.25，约比人声低 12dB）。

命令行没有 Web 预览子命令（源页面 / 成片预览只在 MCP / HTTP 形态提供，见上文「适用形态」）；要在 CLI 链路核对构图，用 `still --at <秒>` 出一张静帧看画面。

**`--page` 只有三种合法写法**，其余一律按路由处理：

| 写法 | 例子 | 说明 |
| --- | --- | --- |
| Next.js 路由 | `/render/demo` | 拼到 `VIDEO_MCP_BASE_URL`（默认 `http://localhost:3000`）后面 |
| 完整 URL | `https://example.com/a.html` | 原样打开 |
| 本地文件 | `"file:///E:/ai/mcp-video/scene.html"` | 推荐写法：`file:///` + 绝对路径，Windows 盘符照样写 `E:/` |

写成本地路径（`./scene.html`、`test/scene.html`、`E:\a\scene.html`）时会先试着按文件打开：能 stat 到真实文件就自动转成 `file://` 并打一行日志（`--page 是本地文件，已按文件打开：file:///…`）；落不到文件才当成路由拼到 `http://localhost:3000` 后面，那时会**不报错地渲染出一张 404 空白页**。判断方法：成片只有几十 KB、看起来全白/全黑，先怀疑路径。不想碰文件系统就用 `--html "<div>…</div>"` 或 `render_video` 的 `html` 参数。

## 客户端配置

项目根目录已有 `.mcp.json`（Claude Code 直接读）：

```json
{
  "mcpServers": {
    "mcp-video": {
      "command": "node",
      "args": ["E:\\ai\\mcp-video\\dist\\index.js"],
      "env": {
        "VIDEO_MCP_BASE_URL": "http://localhost:3000",
        "VIDEO_MCP_OUTPUT_DIR": "E:\\ai\\mcp-video\\renders"
      }
    }
  }
}
```

Cursor 同一份 JSON 结构，写进 `%USERPROFILE%\.cursor\mcp.json` 的 `mcpServers` 里即可（已在本机配好）。

三端配置差异、该调哪个工具的判断表、可直接粘贴的提示词、分镜 JSON 与内联 HTML 模板、报错对照表：**[docs/mcp-usage.md](docs/mcp-usage.md)**。
OpenClaw 接入（Windows 与 WSL 两套）：[docs/mcp-usage.md](docs/mcp-usage.md) 第七节、**[docs/openclaw-wsl.md](docs/openclaw-wsl.md)**。
dsh（DeepSeek Harness）接入：同上第八节，配置写在 `~/.dsh/profiles/<profile>/cordis.patch.yml`。

长视频记得给客户端留足超时，例如 Claude Code：`$env:MCP_TIMEOUT=120000`。服务端另有 `waitSec` 兜底，超时会先返回 `jobId`。

## 服务地址：先读 dev lock，再猜 3000

`next dev` 会把自己的 `pid / 端口 / 地址` 写进 `<项目>/.next/dev/lock`（Next.js 16.5+）。本服务按这个顺序决定渲染哪个地址：

1. `VIDEO_MCP_BASE_URL`（显式配置永远最高优先）
2. `.next/dev/lock` 里记录的地址 —— 但**只有那条记录的进程还活着**才采用。`next dev -p 4100`、端口 3000 被占用后自动换端口、`--hostname 0.0.0.0`，这几种情况都能自动跟上，不用再手配环境变量
3. 兜底 `http://localhost:3000`

找不到项目时从当前目录逐级向上找，也认得 `<repo>/site` 这种「Next 应用在子目录」的布局；项目位置不在当前目录附近时用 `VIDEO_MCP_NEXT_APP_DIR` 直接指过去。

进程已经退出的 lock 会被当成**残留**处理：回落默认端口，并在 `check_dev_server` 的返回里说明「lock 是残留的、pid 已退出」，不会假装服务在跑。

## 编译预检：先问 dev server，再开浏览器

`render_video` / `render_still` / `render_storyboard` 和 CLI 的 `render` / `still` 在采集之前会先问 dev server 一句「这条路由能编译吗」：

- 走 Next.js 的 `/_next/mcp`，先调 `compile_route`（按 URL path 精确定位路由，返回该路由自己的编译问题），不可用时退回 `get_compilation_issues`（全站模块图，不需要浏览器）
- 有 **error 级**问题时立刻中止，一个帧都不采，并把 `文件:行:列 + 标题 + 代码帧` 一起返回；warning 只提示、不阻断
- 路由表里没有这条路由时提示「渲染会得到 404」，但不阻断
- 端点不可用（旧版 Next、没开开关、网络抖动）一律**静默跳过**，绝不因为预检失败挡住正常出片
- `VIDEO_MCP_SKIP_PREFLIGHT=1` 可整体关掉；`dryRun` 预估不触发预检

在 `next.config` 里打开端点（只影响 dev，不影响 build 产物）：

```ts
experimental: { mcpServer: true }
```

实测（Next 16.5.3 + Turbopack）：正常路由预检 302 ms；故意写一个 `import` 不存在模块的页面，119 ms 就返回 `Module not found` 和出错行，CLI 退出码 1、浏览器一次都没启动。

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `VIDEO_MCP_BASE_URL` | 读 dev lock，兜底 `http://localhost:3000` | Next.js 服务地址（显式指定时最优先） |
| `VIDEO_MCP_NEXT_APP_DIR` | 自动向上查找 | 直接指定 Next 项目根（找不到 lock 时用） |
| `VIDEO_MCP_SKIP_PREFLIGHT` | 未设置 | 设为 `1` 关闭 `/_next/mcp` 编译预检 |
| `VIDEO_MCP_SESSION_IDLE_MS` | `3600000`（1 小时） | HTTP 会话空闲多久后被回收（客户端不发 `DELETE` 时的兜底） |
| `VIDEO_MCP_SCENE_PROXY` | 未设置（开启） | 设为 `0` 关闭外部页面的场景子域名同源代理 |
| `VIDEO_MCP_OUTPUT_DIR` | `./renders` | 成片输出目录 |
| `VIDEO_MCP_WORK_DIR` | 系统临时目录 | 帧序列临时目录 |
| `VIDEO_MCP_MAX_CONCURRENCY` | `1` | 同时渲染的任务数上限，超出的排队 |
| `VIDEO_MCP_OUTPUT_QUOTA_GB` | `5` | 成片目录配额，0 表示不限 |
| `VIDEO_MCP_OUTPUT_KEEP_DAYS` | `7` | 多少天内的成片一律不动 |
| `VIDEO_MCP_KEEP_LATEST` | `10` | 无论多老，最新这么多个成片必须留着 |
| `CHROME_PATH` | 自动探测 Chrome/Edge | 浏览器可执行文件 |
| `FFMPEG_PATH` | `ffmpeg` | ffmpeg 可执行文件 |

## 成片目录清理与配额

`renders/` 只增不减会吃满盘。清理逻辑按两刀走，顺序固定：

1. **超期**：`mtime` 超过 `VIDEO_MCP_OUTPUT_KEEP_DAYS`（默认 7 天）的删掉
2. **超配额**：整个目录超过 `VIDEO_MCP_OUTPUT_QUOTA_GB`（默认 5 GB）时，从最老的开始删到配额以下

两道保险，避免误删：

- **最新的 `VIDEO_MCP_KEEP_LATEST`（默认 10）个永不动**，哪怕它很老
- **不是本服务命名的文件永不动**。本服务产物都带 13 位毫秒时间戳（`demo-1797731579698.mp4`、`cover-3s-1797731579698.png`），不符合这个模式的文件（你自己拖进来的 `我的剪辑.mp4`、`notes.txt`）只会被计数，不会被删

```powershell
node dist/index.js clean --dry-run     # 先看会删什么
node dist/index.js clean               # 真删
node dist/index.js clean --quota-gb 20 --days 30 --keep-latest 20
node dist/index.js clean --json        # 给脚本用
```

MCP 客户端里是 `clean_renders`，建议先 `{"dryRun": true}`。

另外：服务**启动时会自动清一次**（同样策略），所以长期跑着不会越积越多；同时会顺手收掉崩溃残留的帧/分段临时目录（`frames-*`、`subs-*`、`sb*`、`cli-*`，同样按保留天数判断，正在跑的目录是新的，碰不到）。`jobs/` 目录不在清理范围内，它有自己的 14 天记录清理。

实测（造 30 个 1 MB 假产物 + 3 个用户文件 + 1 个 20 天前的残留目录）：`--dry-run` 列 20 个待删、磁盘一个没动；真删后剩 10 个本服务产物 + 3 个用户文件，残留目录清掉、`jobs` 保住；把配额压到 3 MB 后按「超出配额」再删 7 个，落到 3.0 MB。

## 实测性能（1080×1920，本机）

本机是 i5-8350U（4 物理核 / 8 逻辑核，笔记本低压 U）。`0.14.0` 前后对比如下（同一条命令、同一个场景文件）：

| 场景 | 0.13.x | 0.14.0 | 变化 |
| --- | --- | --- | --- |
| 8 秒 / 240 帧（CLI `render`） | 29.3 s | **23.9 s** | −18% |
| 15 秒 / 450 帧（CLI `render`） | 56.2 s | **34.1 s** | −39% |
| 6 秒 / 180 帧（Next.js 画布页，MCP 路径） | 28.8 s（`--frame-sync double`） | **24.0 s** | −17% |

三处改动叠出来的：每帧少等一帧 rAF（`frameSync` 默认 `single`）、默认自动分片（2 片）、CLI 也走边采边编（以前 CLI 一直是「全部落盘再编码」）。

单帧拆解仍是这样：

| 环节 | 速度 |
| --- | --- |
| 单帧定位（`__seek` + 等 1 帧合成） | ≈16 ms（等两帧时 ≈23 ms） |
| 单帧采集（JPEG q90，CDP `optimizeForSpeed`） | ≈74 ms（Playwright 默认路径是 95 ms） |
| 逐帧编码（libx264 crf18 preset medium） | ≈45 ms/帧 |
| 烧字幕额外开销 | ≈10–20 ms/帧 |

**结论先说清楚**：采集占单帧耗时的 60% 以上，是绝对瓶颈；编码只有约 45 ms/帧，所以"边采边编"能省的是那部分重叠时间，片越长、编码越重（加字幕、降 CRF、提高分辨率）省得越多。想再快就得从采集本身下手——目前能压的是"并行起进程"（见分片并行），单进程内的截图速度已经接近 CDP 的极限。

**为什么能少等一帧**：`__mcpSeek` 只改 WAAPI 的 `currentTime` 和 `__seek`，真正落地是下一次样式计算 + 合成；而 CDP 的 `Page.captureScreenshot` 自己会强制一次新合成，所以等 1 帧就够。实测把 `--frame-sync double` 和默认 `single` 的成片比对，内联 WAAPI 场景抽 8 个时间点 JPEG 字节哈希完全相同，Next.js 画布页整片 SSIM **1.000000**。留 `double` 是给"在 rAF 里再做异步更新"的页面兜底。

踩过的坑：PNG 帧比 JPEG 慢 4–5 倍（≈400 ms/帧）；多页面 / 多浏览器并行都不提速，反而更慢；`--disable-gpu` 和有头模式都更慢。所以默认单页面 + JPEG q90。

## 边采边编（采集与编码重叠）

以前是「全部帧落盘 → 再起 ffmpeg 编码」，中间那段编码时间纯白等。现在默认边走边编：

```
Playwright 截一帧 → JPEG Buffer → 直接写进 ffmpeg 的 stdin（image2pipe）
                                → ffmpeg 同时编码，采集继续下一帧
```

- 自动生效：`workers=1`（默认）且没传 `keepFrames` 时，`render_video` / `render_storyboard` 的每一段**和命令行 `render`** 都走这条路
- 两个例外仍走两段式：传了 `keepFrames`（这条路不落盘，留不下可复查的帧）、`workers>1`（多页面并行时帧是乱序的，进不了同一条管道）
- 附带好处：中间帧不再写磁盘。30 秒 1080×1920 的帧序列原本几百 MB，现在直接为零
- 背压是真做了的：`stdin.write` 返回 `false` 就等 `drain`，ffmpeg 中途挂掉会和 `close` 赛跑而不是死等；取消时杀 ffmpeg，`EPIPE` 有兜底，不会把服务进程带崩

顺带把截图从 `page.screenshot()` 换成 CDP 的 `Page.captureScreenshot` + `optimizeForSpeed`（Playwright 没暴露这个参数），单帧 95 ms → 74 ms，画面一致。

实测（1080×1920 / 30fps / JPEG q90 / crf18）：

| 场景 | 两段式 | 边采边编 | 变化 |
| --- | --- | --- | --- |
| 6 秒 180 帧 | 28.7 s | 27.0 s | −7% |
| 15 秒 450 帧 | 49.1 s | 47.1 s | −3% |
| 30 秒 900 帧（540×960） | 53.1 s | 49.5 s | −7% |

成片一致性：同一配置两条路出的片，时长 6.000 s 对 6.000 s、帧数 180 对 180、体积同量级；流水线 + 烧字幕抽帧核对过字幕位置与文字正确；分镜三段 + fade 0.5 s 成片 5.000 s（理论 5.000 s）。

## 分片并行（多进程采集）

单进程采集时，截图占单帧耗时的 60% 以上，所以**加页面**（`workers`）没用——它们抢同一个浏览器进程的合成器；真正能压时间的是**加进程**：`shards` 把帧切成 N 段连续区间，每段各起一个浏览器 + 一个 ffmpeg 管道（帧直接进 stdin），分段出好后无损拼接，最后才混音。

```jsonc
{ "html": "…", "durationSec": 30 }          // 不写 shards：按机器自动挑
{ "html": "…", "durationSec": 30, "shards": 3 }  // 想自己指定就写数字
{ "html": "…", "durationSec": 30, "shards": 1 }  // 强制单进程
```

**默认自动分片**（`0.14.0` 起）：片长 ≥ 8 秒、逻辑核 ≥ 4、空闲内存 ≥ 1.5 GB 时取 2 片；逻辑核 ≥ 12 且片长 ≥ 30 秒才取 3 片，其余情况一律单进程。透明底、`keepFrames`、`workers>1` 不分片。命令行 `render` 同一套规则。

实测（1080×1920 / 30 fps，本机 i5-8350U：4 物理核 / 8 逻辑核）：

| 片长 | 1 片 | 2 片 | 3 片 |
| --- | --- | --- | --- |
| 8 秒 240 帧 | 29.3 s | **24.6 s（−16%）** | 28.4 s |
| 15 秒 450 帧 | 56.2 s | **42.7 s（−24%）** | 47.5 s |

- **不是 2 倍，也做不到 2 倍**：就算采集时间归零，也还有编码和浏览器启动的固定开销。
- **片数不是越多越好，跟物理核和内存走**：这台机器只有 4 个物理核、空闲内存 2.4 GB，3 片要同时开 3 个浏览器 + 3 个 ffmpeg，反而退回去（比 2 片慢 4~11 s）。所以自动策略保守取 2，只有核更多、内存更宽裕时才会给 3。想要 3 片就显式写 `shards: 3`，自己这台机器跑得动就用。
- 正确性：450 帧的片，分 2/3/4 片后帧数仍是 450，时长仍是 15.000 s；接缝前后连续 11 帧逐帧哈希无重复（没有丢帧/冻帧），与整片对应帧 SSIM 0.9985（差异仅来自各段独立 x264 编码）。`0.14.0` 自动 2 片出的 15 秒片与手工 2 片出的片 SSIM **1.000000**。
- 每片至少 60 帧（2 秒）才值得多起浏览器：短片传大 `shards` 会自动收敛，3 秒片仍是单进程。
- 音频不参与分片：分段是纯画面，拼完才用 `muxAudio` 混人声/BGM，避免各段 AAC 边界对不齐；响度归一化与淡入淡出也都在整片做一次。
- 字幕按分片时间窗切片（`prepareSubtitleFile` 的 `window`），跨片的一句会被正确平移，实测 1.5 s 处显示的仍是第二句。
- `shards` 与 `workers` 互斥：走了分片就是每片 1 个页面；也不能同时 `keepFrames`（中间帧不落盘）。

## 透明底视频（webm + alpha）

要往实拍画面上叠的动画（贴片、口播角标、片头字），跑成带 alpha 的 webm：

```jsonc
{ "html": "…", "durationSec": 4, "transparent": true }   // → xxx.webm（VP9 + alpha）
```

```powershell
node dist/index.js render --page "file:///E:/ai/mcp-video/scene.html" --duration 4 --transparent --name overlay
```

- 采集端：CDP 把页面默认背景色的 alpha 设成 0，再用 CSS 把 `html/body/#__next/main` 的背景压成 `transparent`；编码端强制 PNG 帧（JPEG 没有 alpha）。
- 编码：`libvpx-vp9` + `yuva420p`，`-b:v 0 -crf 28 -row-mt 1`，**必须 `-auto-alt-ref 0`**（开了 alt-ref 会把 alpha 平面吃掉）；webm 不能带 `-movflags +faststart`；有音频时用 `libopus 128k`（webm 不收 AAC）。
- 透明底**不走分片**：分段拼接会打断 alpha 链，所以 `shards` 在 `transparent` 下自动收敛为 1，速度会比不透明同片长约慢 1 倍。
- 播放注意：Alpha 只在支持 VP9 alpha 的播放器里可见（Chrome/Edge、剪映、AE/PR 导入 webm）；Safari/iOS 等仍可能需要 HEVC-alpha MP4。
- 本服务只接受经过验证的透明链路。`transparentFormat=hevc` 会明确拒绝，避免把普通 HEVC MP4 当透明片交付；HEVC Alpha 需等专用双轨 QuickTime 编码链路可复现后再启用。
- 实测（1080×1920 / 30 fps / 1 秒片）：采集 PNG 的 alpha 分布为 94.9% 全透明，成片 webm 解码后仍是 94.6% 全透明（`-c:v libvpx-vp9` 解码可见 alpha 平面）；带音轨时 `vp9 + opus 48 kHz`，响度 **−16.8 dB**（走 loudnorm）。

## 多比例一次出（9:16 / 1:1 / 16:9）

一份内容投三个平台，不用渲三次：

```jsonc
{ "html": "…", "durationSec": 15, "sizes": ["vertical", "square", "landscape"] }
```

```powershell
node dist/index.js render --page "file:///E:/ai/mcp-video/scene.html" --duration 15 --sizes vertical,square,landscape
```

- 可选值：`vertical`(1080×1920) / `square`(1080×1080) / `landscape`(1920×1080) / `portrait`(1080×1350)，按数组顺序渲染，文件名带 `-<预设>` 后缀；`sizes` 一旦给了，`size`/`width`/`height` 就不生效。
- 每份**独立重排版字幕**：ASS 的字号、底边距都按该份高度缩放，方图/横版的字幕不会显得巨大或贴边。
- 回执给多条 `resource_link`（每条一个成片），`outputPaths` 一并写进任务记录；失败或取消时全部半成品一起清。
- 耗时约等于各份相加（同一时刻只渲一份，避免抢核）：1080×1920 + 1080×1080 + 1920×1080 各 60 帧，合计 30 s。
- 与 `transparent` 可叠加，多份全是 webm。

## 测试与代码检查

```powershell
npm run typecheck   # tsc --noEmit，只做类型检查
npm run lint        # eslint（flat config，type-aware 规则）
npm test            # 编译 test/ → .test-build，再用 node --test 跑全部用例
```

- 测试用 Node 内置 `node:test`，不引 Jest/Vitest。用例写成 TypeScript，由 `tsconfig.test.json` 编到 `.test-build/`（已 gitignore），再交给 `node --test` 执行。
- 58 个用例 / 14 个 suite，只测不碰机器资源的纯逻辑：
  - `test/subtitles.test.ts` — SRT/VTT 解析（乱序、BOM、CRLF、非法块）、窗口切片（平移、边界截断、<80 ms 残句丢弃）、ASS 生成（PlayRes、字号与底边距随高度缩放、花括号转义、`\N` 换行）、落盘与文件名清洗。
  - `test/cleanup.test.ts` — 配额/超期两刀、最新 N 个保护、dry-run 不动盘、非本服务文件名只计数不删、残留临时目录清理但保留 `jobs/`。
  - `test/audio.test.ts` — 滤镜图拼装：输入索引、ducking 开关、淡入淡出起止、`loudnorm` 与重采样顺序、浮点定点。
  - `test/core.test.ts` — `slugify`、`isCancelled` 跨包判定、`TRANSITION_TYPES` 表完整性、`planShards` 切分（整除/除不尽/上限 4/片数不超过帧数）、`planAutoShards` 自动片数（短片/透明底/核数/内存/大核机）、`resolveFrameSync` 默认值、`planSizeTargets` 多比例（单份回退、顺序与 tag、空数组、预设宽高均为偶数）。
  - `test/bench-scene.html` — 性能基准用的固定场景（WAAPI 动画 + 中文文字），配合 CLI `render --page file:///... --duration 8` 复跑上面的数字。
- 真实出片链路（Chrome + ffmpeg，慢且吃机器）不进单测，交给 `npm run e2e` 和 `e2e.yml` 里的 `ci-smoke`。
- 坑：`node --test` 要传 glob，`node --test ".test-build/test/**/*.test.js"`；直接传目录会 `MODULE_NOT_FOUND`。

## CI

| 工作流 | 触发 | 跑在哪 | 内容 |
| --- | --- | --- | --- |
| `ci.yml` | push main / PR / 手动 | GitHub `ubuntu-latest` | `npm ci` → `npm run build` → `npm run lint` → `npm test` → 入口冒烟 |
| `e2e.yml` | 手动 / 每天 08:00（北京时间） | 本机 self-hosted（`STARLAKE`） | 环境自检（node/ffmpeg/Chrome）→ 构建 → `test/ci-smoke.mjs` 用内联 HTML 出 1 秒片并校验时长 |

`test/ci-smoke.mjs` 不需要 Next.js 站点，只依赖 Chrome + ffmpeg，所以能放进自动化。

本机 runner 位置与运维（Windows，无管理员权限）：

```powershell
# 已装：C:\actions-runner，标签 self-hosted,windows,starlake
# 已注册计划任务 GitHubRunner-mcp-video，用户登录时自动拉起

Get-ScheduledTask GitHubRunner-mcp-video        # 看状态
Start-ScheduledTask GitHubRunner-mcp-video      # 启动
Stop-Process -Name Runner.Listener -ErrorAction SilentlyContinue   # 停止
gh api repos/dao-ai/mcp-video/actions/runners --jq '.runners[]|{name,status}'
```

要卸载 runner：`cd C:\actions-runner; .\config.cmd remove --token (gh api -X POST repos/dao-ai/mcp-video/actions/runners/remove-token --jq .token)`，再删计划任务。

## 发版

版本号只有一份：`package.json`。`dist/index.js` 运行时直接读它，`--version`、MCP 握手报的版本、`serverInfo` 全都来自这里，不存在第二处要同步的常量。

**发布走 GitHub Actions，不要本地 `npm publish`**：只有 Actions 能拿到 OIDC（`id-token`），本地发布出来的包没有 provenance。

```powershell
cd E:\ai\mcp-video
npm version patch --no-git-tag-version     # 或 minor / 指定具体版本号
npm run build
node test/ci-smoke.mjs                     # 需要本机 Chrome + ffmpeg

# 先把 CHANGELOG.md 的 [Unreleased] 落成 [x.y.z] - 日期，再提交
git add -A
git commit -m "chore(release): x.y.z"
git tag -a vX.Y.Z -m "vX.Y.Z"
git push origin main --tags                 # ← 推 tag 即触发 publish.yml
```

`publish.yml` 做的事：校验 tag 与 `package.json` 版本一致 → `npm ci` → build / lint / test / 入口冒烟 → `npm publish --provenance --access public` → 睡 60 秒核对 `dist-tags` 与 `dist.attestations`。也可以手动跑（`gh workflow run publish.yml`，带 `dry_run=true` 只构建不发布）。

### 来源证明（provenance）

从 0.12.2 起每个版本都带 provenance，消费者可以验：

```powershell
npm audit signatures            # 在装了本包的项目里跑
npm view @dao-ai/mcp-video@0.13.0 --json dist.attestations
```

- **前提是源码仓库公开**。npm 官方明确：私有仓库即使包本身是 public 也不会生成 provenance（发布直接 422），这也是本仓库 2026-12-20 转为 public 的原因。
- 认证用仓库 secret `NPM_TOKEN`（能跳过 2FA 的 automation token），签名用 Actions 的 OIDC token，两者缺一不可：`id-token: write` 权限写在 workflow 里，别删。
- 以后若改用 [trusted publishing](https://docs.npmjs.com/trusted-publishers/)（在 npmjs.com 包设置里绑定本仓库和 `publish.yml`），就可以彻底删掉 `NPM_TOKEN`，provenance 会自动生成，连 `--provenance` 都不用写。

本地手动发布（应急）仍可用，但会丢 provenance：

```powershell
npm publish --registry https://registry.npmjs.org/ --userconfig C:\Users\Lenovo\.npmrc
```

三个坑（都踩过）：

1. **必须显式带 `--registry` 和 `--userconfig`**。有些环境的 npm 默认走镜像 + 另一个 `.npmrc`，token 明明有效也一直报 `ENEEDAUTH`，很容易误判成 token 失效。
2. **token 要能跳过 2FA**。账号开了两步验证时，普通 granular token 发布会被拒：`403 Two-factor authentication or granular access token with bypass 2fa enabled is required`。换成 Classic 的 **Automation** 类型，或 Granular 里勾上 **Bypass 2FA**，写进用户级 `.npmrc`：

   ```
   //registry.npmjs.org/:_authToken=npm_xxxxxxxx
   ```
3. **发布后 packument 有缓存**。`npm view <包> version` 可能还显示旧版本，别急着重发。直接查版本端点，或等一两分钟：

   ```powershell
   npm view @dao-ai/mcp-video@0.1.1 version --registry https://registry.npmjs.org/
   npx -y --registry https://registry.npmjs.org/ @dao-ai/mcp-video --version   # 终检
   ```

重复版本号会被 registry 拒绝；`prepublishOnly` 已挂 `npm run build`，发布前会自动再编译一次。

## 目录

```
mcp-video/
├── src/             MCP 工具定义、任务队列、逐帧采集与编码
├── site/            Next.js 画布（示例页 /render/demo），独立依赖
├── test/
│   ├── subtitles.test.ts / cleanup.test.ts / core.test.ts   单元测试（node:test）
│   ├── e2e.mjs      stdio 全链路自测（需 Next.js 在跑）
│   ├── ci-smoke.mjs CI 用冒烟（内联 HTML，不依赖站点）
│   ├── prompts-smoke.mjs     提示词模板冒烟
│   └── bench*.mjs   性能基准
├── eslint.config.mjs、tsconfig.test.json   代码检查与测试编译配置
├── examples/        inline-motion.html、storyboard-30s.json（可直接跑）
├── .github/workflows/  ci.yml、e2e.yml
├── renders/         成片输出
└── dist/            编译产物（MCP 入口）
```

## 限制

- 依赖本机 Chrome 与 ffmpeg；服务端必须能访问 Next.js（本地 stdio，不对外暴露端口）
- 逐帧截图跑的是整机 CPU，边渲染边做重活会拖慢并影响每帧耗时；自动分片会同时开 2 个浏览器 + 2 个 ffmpeg，内存紧张时会自动退回单进程（也可以显式 `shards: 1`）
- 页面里的 `position: fixed` 元素不会滚动，需要滚动动画时自己用 `transform` 模拟
- 音频按整轨处理（含淡入淡出、ducking、响度归一化），不做逐帧波形对齐
- 透明底当前只交付 VP9 alpha 的 webm：本地/跨平台 FFmpeg 没有可靠 HEVC alpha 编码链路；`transparentFormat=hevc` 会明确拒绝普通 HEVC 伪透明片
- 多比例一次出只支持 `vertical` / `square` / `landscape` / `portrait` 四个预设，任意自定义宽高只能单份出



