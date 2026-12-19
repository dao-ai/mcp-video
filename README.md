# nextjs-video-mcp

![CI](https://github.com/dao-ai/mcp-video/actions/workflows/ci.yml/badge.svg)

把 **Next.js 页面当画布出视频** 的 MCP 服务。智能体（Claude Code / Cursor / 任何支持 MCP 的客户端）调用工具，服务用真实 Chrome 逐帧定位动画并截图，再用 ffmpeg 编码成 H.264 MP4。

独立项目，不绑定某个仓库：渲染目标是任意跑得起来的 Next.js 站点（默认 `http://localhost:3000`），也可以直接喂 URL 或内联 HTML。

不是录屏：每一帧都把页面时钟拨到确定时刻再截图，所以**不卡、不掉帧、可复现**，同一份页面渲染两次结果完全一致。

## 工作原理

```
智能体 → MCP 工具(render_video) → Playwright 驱动本机 Chrome
                                     ├─ 定位动画：window.__seek(tMs) / CSS 动画 / <video>
                                     ├─ 逐帧 JPEG 截图（帧号 000001.jpg …）
                                     └─ ffmpeg 编码 → H.264 MP4（可混音轨）
```

## 工具

| 工具 | 作用 |
| --- | --- |
| `check_dev_server` | 出片前确认 Next.js 服务在跑，返回状态与建议 |
| `render_still` | 截某一时刻的单帧 PNG，用来跟用户确认构图 |
| `render_video` | 渲染成片。长视频先返回 `jobId`，避免客户端超时 |
| `render_storyboard` | 分镜批量：多段渲染 + 自动拼接成一条长片 |
| `get_render` | 按 `jobId` 查进度 / 取成片 |
| `list_renders` | 列出输出目录里的成片与静帧 |

### 提示词模板（客户端里打 `/` 就有）

| 模板 | 用途 | 参数 |
| --- | --- | --- |
| `vertical_video` | 一句话出竖版短视频，自动走「静帧确认 → 出片」 | `topic`、`seconds` |
| `storyboard_from_script` | 文案自动拆分镜，一次调用出长片 | `script`、`page` |
| `quick_motion_html` | 不改项目，现场写 HTML 动画出片 | `idea` |
| `daily_brief_video` | 当天日报 → 出片 → 封面 → 飞书推送 → 发布包，一条命令跑完 | `date`、`targetSec`、`push` |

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
```

- 任一段带 `audioPath` 时，其余段自动补**等长静音**，保证拼接后音轨一致
- 各段统一重编码为 **48 kHz / 立体声 AAC**，避免采样率不一致导致拼接时长漂移（踩过：44.1k 与 48k 混拼，4 秒片变 4.38 秒）
- 拼接优先 `-c copy` 无损，失败自动回退重编码
- 各段视频参数必须一致（同分辨率、同帧率、同编码），工具内部已统一

`render_video` 主要参数：

- `page` / `html`：二选一。`page` 可传 `/render/demo` 这样的路由，也可传完整 URL 或 `file://`
- `size`：`vertical`(1080×1920) / `square`(1080×1080) / `landscape`(1920×1080) / `portrait`(1080×1350)，也可用 `width`+`height` 自定义
- `durationSec`（默认 6）、`fps`（默认 30）、`startOffsetSec`（从动画第几秒开拍）
- `audioPath` + `audioVolume`：混入音轨
- `crf`（默认 18，越小越清晰）、`workers`（默认 1，本机实测并行反而慢）
- `waitSelector` / `hideSelectors`：等元素就绪 / 隐藏元素
- `waitSec`（默认 40）：同步等待上限，超时先返回 `jobId`
- `keepFrames`：保留中间帧便于排查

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

画布在 `site/`（Next.js 应用，`/render/brief`、`/render/cover`、`/render/demo`），渲染引擎是仓库根的 MCP。两者同一个仓库、两条命令，不再跨项目。

成片默认在 `E:\ai\mcp-video\renders\`。

## 命令行出片（给计划任务用）

MCP 是 stdio 服务，计划任务没有 MCP 客户端。所以同一份代码留了一条一次性命令：

```powershell
node dist/index.js render --page /render/brief --duration auto --fps 30 --size vertical --name brief-2026-12-18
node dist/index.js still  --page /render/brief --at 1.5 --name cover     # 出竖版封面图
```

`--duration auto` 会先打开页面读它自己声明的 `window.__meta.durationSec`，让页面成为时长的唯一真相；命令结束打印一段 JSON（`output / frames / sizeBytes / elapsedSec`）。参数：`--page --duration --fps --size --name --out-dir --crf --audio --volume --bgm --bgm-volume --wait-selector --workers --keep-frames`。`--bgm` 传一条音乐文件即可循环铺满全片，和 `--audio` 混成一条音轨（默认增益 0.25，约比人声低 12dB）。

## 案例：机枢日报 → 竖版晨报视频

`scripts/brief-json.mjs` 把公众号日报 md 解析成镜头数据，`scripts/narrate.mjs` 用 edge-tts 合成旁白并用**真实音频时长反推每段镜头时长**，`src/app/render/brief/` 是配套场景页，`scripts/render-brief.ps1` 串起「解析 → 旁白 → 起 dev server → 出片 → 写锁 → 记日志」，已注册为每日 10:30 / 11:30 / 15:30 的 Windows 计划任务 `McpVideo-BriefVideo`。

```powershell
npm run brief            # 只解析 md
npm run narrate          # 只做旁白（zh-CN-XiaoxiaoNeural，+10%）
powershell -File scripts\render-brief.ps1              # 全链路（-Force 重出 / -DryRun 只解析 / -NoVoice 纯字卡 / -NoBgm 不垫乐 / -BgmVolume 0.25）
npm run video:brief -- -Date 2026-12-19 -TargetSec 58  # 同一条流水线的 npm 入口（也可给 MCP 的 daily_brief_video 用）
```

实测 5 条要闻出 70.1s 成片（1080x1920、30fps、8.9MB、带旁白与垫乐），采集 2102 帧约 140ms/帧，全流程约 6 分钟，零 API 成本（edge-tts 免费）。设计取舍、镜头节奏、旁白对齐、配乐、封面、失败处理见 [docs/brief-video-pipeline.md](docs/brief-video-pipeline.md)。

出片后还会自动截一张竖版封面（`/render/cover` 静态页，1080x1920），单独出：`node dist\index.js still --page /render/cover --size vertical --name brief-cover`。

最后一步是推送：`scripts/push-brief.mjs` 用 `lark-cli` 发一条飞书视频消息（带封面），并把成片与封面归档到飞书云盘拿长期链接。默认发给本人，`BRIEF_PUSH_TO=oc_xxx` 换群，`-NoPush` 关掉。抖音没有接——本机开放 CLI 只有数据查询，没有发布接口。

抖音/视频号这类没接口的平台走「发布包」：`scripts/publish-pack.mjs` 生成 `publish/<date>-douyin/`（成片、封面、≤30 字标题、含话题标签的简介、上传说明）并压成同名 zip，流水线默认就出。想发 1 分钟以内的抖音版，加 `-TargetSec 55`。

抖音自动发布走 `scripts/douyin-publish.mjs`（扫码授权 → `upload_video` → `create_video`），代码已就绪，**卡在开放平台「代替用户发布内容到抖音」权限审批**，申请步骤和接口细节见 [docs/douyin-publish.md](docs/douyin-publish.md)。凭据就位后给流水线加 `-Douyin` 即可全自动。

## 客户端配置

项目根目录已有 `.mcp.json`（Claude Code 直接读）：

```json
{
  "mcpServers": {
    "nextjs-video": {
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

长视频记得给客户端留足超时，例如 Claude Code：`$env:MCP_TIMEOUT=120000`。服务端另有 `waitSec` 兜底，超时会先返回 `jobId`。

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `VIDEO_MCP_BASE_URL` | `http://localhost:3000` | Next.js 服务地址 |
| `VIDEO_MCP_OUTPUT_DIR` | `./renders` | 成片输出目录 |
| `VIDEO_MCP_WORK_DIR` | 系统临时目录 | 帧序列临时目录 |
| `CHROME_PATH` | 自动探测 Chrome/Edge | 浏览器可执行文件 |
| `FFMPEG_PATH` | `ffmpeg` | ffmpeg 可执行文件 |

## 实测性能（1080×1920，本机）

| 环节 | 速度 |
| --- | --- |
| 单帧采集（JPEG q90，含定位+合成） | ≈130–160 ms |
| 逐帧编码（libx264 crf18 preset medium） | ≈45 ms/帧 |

- 6 秒 / 30fps（180 帧）：采集约 28 s，编码约 8 s
- 30 秒 / 30fps：约 3 分钟，建议走 `get_render` 轮询

踩过的坑：PNG 帧比 JPEG 慢 4–5 倍（≈400 ms/帧）；多页面 / 多浏览器并行都不提速，反而更慢；`--disable-gpu` 和有头模式都更慢。所以默认单页面 + JPEG q90。

## CI

| 工作流 | 触发 | 跑在哪 | 内容 |
| --- | --- | --- | --- |
| `ci.yml` | push main / PR / 手动 | GitHub `ubuntu-latest` | `npm ci` → `npm run build`（tsc 严格模式类型检查）→ 入口冒烟 |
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

## 目录

```
mcp-video/
├── src/             MCP 工具定义、任务队列、逐帧采集与编码
├── site/            Next.js 画布（/render/brief、cover、demo），独立依赖
├── test/
│   ├── e2e.mjs      stdio 全链路自测（需 Next.js 在跑）
│   ├── ci-smoke.mjs CI 用冒烟（内联 HTML，不依赖站点）
│   ├── prompts-smoke.mjs     提示词模板冒烟
│   └── bench*.mjs   性能基准
├── examples/        inline-motion.html、storyboard-30s.json（可直接跑）
├── .github/workflows/  ci.yml、e2e.yml
├── renders/         成片输出
└── dist/            编译产物（MCP 入口）
```

## 限制

- 依赖本机 Chrome 与 ffmpeg；服务端必须能访问 Next.js（本地 stdio，不对外暴露端口）
- 逐帧截图跑的是整机 CPU，边渲染边做重活会拖慢并影响每帧耗时
- 页面里的 `position: fixed` 元素不会滚动，需要滚动动画时自己用 `transform` 模拟
- 音频只做整轨混入，不做逐帧对齐
