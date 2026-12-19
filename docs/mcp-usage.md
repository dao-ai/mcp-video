# 在 Claude Code / Cursor 里用这个 MCP

目标：打开客户端，说一句话就能出片，不用记参数。这份文档是给人看的「照抄版」，工具细节在 [README](../README.md)。

## 一、接入（一次就够）

服务是本地 stdio，不占端口。前提：Chrome 已装、ffmpeg 在 PATH、`npm run build` 过。

**Claude Code**（项目根 `.mcp.json`，已在仓库里）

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

**Cursor**：同一份 JSON 写进 `%USERPROFILE%\.cursor\mcp.json` 的 `mcpServers`。

**VS Code / Cline**：`command`、`args`、`env` 三个字段原样搬，包在各自客户端的 `mcpServers` 里即可。

长片要给客户端留超时（Claude Code：`$env:MCP_TIMEOUT=120000`），服务端 `waitSec` 会兜底，超时先返回 `jobId`。

## 二、该调哪个工具

| 想干的事 | 调它 | 关键参数 |
| --- | --- | --- |
| 出片前看服务活没活 | `check_dev_server` | `page` |
| 先看一眼构图对不对 | `render_still` | `page` + `atSec` |
| 一条片子（≤15s 建议一条过） | `render_video` | `page`/`html`、`durationSec`、`size` |
| 长片 / 多段拼 / 一次出 30s+ | `render_storyboard` | 顶层 `page` + `segments[]` |
| 查进度、取成片 | `get_render` | `jobId` |
| 找之前的产物 | `list_renders` | `limit` |

三条经验：

1. **先静帧再出片**。构图问题在 1 帧上改，比在 180 帧上改便宜 100 倍。
2. **超过 15 秒别用 `render_video`**，用 `render_storyboard` 分段，每段独立失败可重试，也避免客户端超时。
3. **同样的 `page` + 参数，渲染结果完全一致**。所以改画面就改页面代码，不要反复调 MCP 参数去凑。

## 三、提示词模板（客户端里打 `/` 就有）

服务注册了 4 个 prompt，参数填完直接变成一段需求交给智能体：

| 模板 | 用途 | 参数 |
| --- | --- | --- |
| `vertical_video` | 一句话出竖版短视频，自动走「静帧确认 → 出片」 | `topic`、`seconds` |
| `storyboard_from_script` | 文案自动拆分镜，一次调用出长片 | `script`、`page` |
| `quick_motion_html` | 不改项目，现场写 HTML 动画出片 | `idea` |
| `daily_brief_video` | 转发到日报视频流水线（脚本在 `E:\ai\short-videos\brief-video`） | `date`、`targetSec`、`push` |

客户端不显示 prompts 时，直接把这句粘进去效果一样：

```
帮我做一个 12 秒竖版短视频，主题：本周三条 AI 新闻。
先 render_still 出一帧给我确认构图，再 render_video 出片（size=vertical, fps=30）。
出完告诉我路径、分辨率、时长、体积。
```

### 日报视频（`daily_brief_video`，流水线已迁出）

模板只做转发：真正的脚本、页面、数据和计划任务都在 `E:\ai\short-videos\brief-video`。在那边跑：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File E:\ai\short-videos\brief-video\scripts\render-brief.ps1                    # 今天，默认推飞书
powershell ... -File ...\render-brief.ps1 -Date 2026-12-19 -TargetSec 58   # 指定日期，压到 58 秒抖音版
powershell ... -File ...\render-brief.ps1 -NoPush -NoPack                  # 只出片，不推送不出包
```

细节看 `E:\ai\short-videos\brief-video\README.md`：日报 md 缺失不编内容、跑完读日志与锁文件、退出码 3/4/5 的含义都在里面。

## 四、分镜批量：两种模式照抄

**① 同一页面续切**（最常用，旁白对齐后每段只改时长）

```json
{
  "page": "/render/demo",
  "name": "demo-30s",
  "segments": [
    { "durationSec": 4.2, "note": "开场标题" },
    { "durationSec": 12.6, "note": "第一段" },
    { "durationSec": 11.8, "note": "第二段" },
    { "durationSec": 9.5, "note": "尾板" }
  ]
}
```

第 2 段自动从 4.2s 处接着渲，第 3 段从 16.8s 处，**不需要写 `startOffsetSec`**。

**② 多页拼装 + 每段自带旁白**

```json
{
  "segments": [
    { "page": "/render/title", "durationSec": 3, "audioPath": "E:\\audio\\intro.m4a" },
    { "page": "/render/body", "durationSec": 12, "audioPath": "E:\\audio\\body.m4a" },
    { "html": "<div style='display:grid;place-items:center;height:100vh;background:#0b1020;color:#fff;font:700 96px/1.2 sans-serif'>关注「机枢漫笔」</div>", "durationSec": 2 }
  ]
}
```

- 任一段有 `audioPath`，其余段自动补**等长静音**，拼完音轨不跳
- 各段统一 48kHz / 立体声 / 同帧率，避免拼接后时长漂移
- 想要整片一条音轨：各段都不给 `audioPath`，顶层给 `audioPath`

分镜 JSON 的现成模板见 [`examples/storyboard-30s.json`](../examples/storyboard-30s.json)。

## 五、内联 HTML 出片（试效果最快）

不想动 Next.js 项目时，直接把 HTML 字符串传给 `html`：

```html
<!doctype html>
<html><body style="margin:0;height:100vh;display:grid;place-items:center;background:#0b1020;color:#fff;font-family:system-ui">
  <div id="t" style="font:800 140px/1.1 system-ui;letter-spacing:-.02em">AI 日报</div>
  <style>
    @keyframes in { from { opacity:0; transform:translateY(60px) } to { opacity:1; transform:none } }
    #t { animation: in 1.2s cubic-bezier(.2,.8,.2,1) both }
  </style>
</body></html>
```

- 只用 CSS 动画（`@keyframes`）时服务会自动定位动画时间轴，**6 秒内一定拍完**
- 要精确控制就用 `window.__seek(tMs)` 改样式，比 CSS 动画更可控
- 别用 `Math.random()` / `setTimeout` 驱动画面，逐帧截图会闪
- 完整可跑的例子：[`examples/inline-motion.html`](../examples/inline-motion.html)

## 六、常见报错

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `连不上 http://localhost:3000` | Next.js 没起 | 在站点目录 `npm run dev` |
| `HTTP 404` | 路由不存在 | 确认 `src/app/render/<场景>/page.tsx` 拼出的路径 |
| 画面不动的重复帧 | 动画没挂到 `__seek` 或 CSS 时间轴 | 页面里补 `window.__seek`，别用 `setTimeout` |
| 客户端超时但服务还在跑 | 片子太长 | 用 `get_render` 取 `jobId` 结果，或拆成 `render_storyboard` |
| 拼接后时长不对 | 音轨采样率不一致 | 服务已强制 48k；自己拼段时别混 44.1k |
| 成片末尾有静音尾巴 | AAC 编码补齐 | 传 `trimSec`（`render_storyboard` 自动处理） |
