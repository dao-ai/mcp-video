# 在 Claude Code / Cursor 里用这个 MCP

目标：打开客户端，说一句话就能出片，不用记参数。这份文档是给人看的「照抄版」，工具细节在 [README](../README.md)。

## 一、接入（一次就够）

服务是本地 stdio，不占端口。前提：Chrome 已装、ffmpeg 在 PATH、`npm run build` 过。

**Claude Code**（项目根 `.mcp.json`，已在仓库里）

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

**Cursor**：同一份 JSON 写进 `%USERPROFILE%\.cursor\mcp.json` 的 `mcpServers`。

**VS Code / Cline**：`command`、`args`、`env` 三个字段原样搬，包在各自客户端的 `mcpServers` 里即可。

长片要给客户端留超时（Claude Code：`$env:MCP_TIMEOUT=120000`），服务端 `waitSec` 会兜底，超时先返回 `jobId`。

## 二、该调哪个工具

| 想干的事 | 调它 | 关键参数 |
| --- | --- | --- |
| 出片前看服务活没活 | `check_dev_server` | `page` |
| 导出前 Web 预览源页面、拖时间轴定位 | `preview_scene` | `page`/`html`、`size`、`durationSec` |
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

服务注册了 3 个 prompt，参数填完直接变成一段需求交给智能体：

| 模板 | 用途 | 参数 |
| --- | --- | --- |
| `vertical_video` | 一句话出竖版短视频，自动走「静帧确认 → 出片」 | `topic`、`seconds` |
| `storyboard_from_script` | 文案自动拆分镜，一次调用出长片 | `script`、`page` |
| `quick_motion_html` | 不改项目，现场写 HTML 动画出片 | `idea` |

客户端不显示 prompts 时，直接把这句粘进去效果一样：

```
帮我做一个 12 秒竖版短视频，主题：本周三条 AI 新闻。
先 render_still 出一帧给我确认构图，再 render_video 出片（size=vertical, fps=30）。
出完告诉我路径、分辨率、时长、体积。
```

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
- 页面自己用 Web Audio 合成的音效：段里写 `"pageAudio": true`（必须同时给 `durationSec`），见 README「导出页面里的声音」

分镜 JSON 的现成模板见 [`examples/storyboard-30s.json`](../examples/storyboard-30s.json)。

## 五、内联 HTML 出片（试效果最快）

不想动 Next.js 项目时，直接把 HTML 字符串传给 `html`：

```html
<!doctype html>
<html><body style="margin:0;height:100vh;display:grid;place-items:center;background:#0b1020;color:#fff;font-family:system-ui">
  <div id="t" style="font:800 140px/1.1 system-ui;letter-spacing:-.02em">AI 速览</div>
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
| 成片全白/全黑、只有几十 KB，也不报错 | `page` 写了本地路径，但没落到真实文件，被当成路由拼成 `localhost:3000/a.html` | 本地文件写 `file:///` 绝对地址（`file:///E:/ai/mcp-video/a.html`）；能 stat 到的本地路径会自动转换并打日志，转换没出现就说明路径写错了 |
| 画面不动的重复帧 | 动画没挂到 `__seek` 或 CSS 时间轴 | 页面里补 `window.__seek`，别用 `setTimeout` |
| 客户端超时但服务还在跑 | 片子太长 | 用 `get_render` 取 `jobId` 结果，或拆成 `render_storyboard` |
| 拼接后时长不对 | 音轨采样率不一致 | 服务已强制 48k；自己拼段时别混 44.1k |
| 成片末尾有静音尾巴 | AAC 编码补齐 | 传 `trimSec`（`render_storyboard` 自动处理） |

## 七、OpenClaw 接入

OpenClaw 的 Gateway 常驻运行，由它 spawn 这个 stdio 服务；但**画布不会替我们起**，3000 一断，所有渲染都报连不上。

前置：

```powershell
cd E:\ai\mcp-video
npm run build        # 改过 src 就必须重建，OpenClaw 跑的是 dist/index.js
npm run site         # 画布常驻 3000，另开一个窗口挂着
```

### 方式一：CLI（推荐）

`openclaw mcp add` 会在保存前先探测一遍服务。路径用正斜杠，省掉 Windows 反斜杠在 JSON 里的双写：

```powershell
openclaw mcp add mcp-video `
  --command node `
  --arg E:/ai/mcp-video/dist/index.js `
  --env VIDEO_MCP_BASE_URL=http://localhost:3000 `
  --env VIDEO_MCP_OUTPUT_DIR=E:/ai/mcp-video/renders `
  --cwd E:/ai/mcp-video `
  --timeout 180
```

### 方式二：写进 `~/.openclaw/openclaw.json`

```json
{
  "mcp": {
    "servers": {
      "mcp-video": {
        "command": "node",
        "args": ["E:/ai/mcp-video/dist/index.js"],
        "cwd": "E:/ai/mcp-video",
        "env": {
          "VIDEO_MCP_BASE_URL": "http://localhost:3000",
          "VIDEO_MCP_OUTPUT_DIR": "E:/ai/mcp-video/renders"
        },
        "requestTimeoutMs": 180000,
        "enabled": true
      }
    }
  }
}
```

- `command` 必填，`args` / `env` / `cwd` / `enabled` 可选；`enabled: false` 是留着定义但不连接
- **一个服务器只能二选一**：要么 `command`（stdio），要么 `url`（HTTP）。同时写会被配置校验拒掉。这个 MCP 是纯 stdio，只填 `command` 那套

### 方式三：Control UI

设置 → MCP → Add server，名字 `mcp-video`，传输选 **Stdio**，命令 `node E:/ai/mcp-video/dist/index.js`；保存后到页面下方的配置编辑器补 `env` 和超时。

### 验证

```powershell
openclaw mcp doctor mcp-video --probe   # 真开一次客户端会话，证明可达
openclaw mcp status --verbose              # Gateway 在跑时只能用这个看已存定义
```

坑：`--probe` 若遇到本地 Gateway 占用状态目录会拒绝执行，要求先停 Gateway。所以验证顺序是「停 Gateway → probe → 再起 Gateway」，或者干脆在 Control UI 里看工具清单。

### Windows 上的三个专有坑

1. **`env` 里的进程注入变量会被静默丢弃**：`NODE_OPTIONS`、`PYTHONSTARTUP`、`LD_*`、`DYLD_*`、`BASH_FUNC_*` 等一律被过滤并只记一条 warning。我们只用 `VIDEO_MCP_*`，不受影响；以后也别想靠 `NODE_OPTIONS` 给这个服务传参。
2. **写操作要先停 Gateway**：`add`、`set`、`configure`、`tools`、`unset` 都要求先停本地 Gateway，运行期间改配置只能走 Control UI。
3. **长片超时**：OpenClaw 默认 `requestTimeoutMs` 是 60 秒，`render_video` 出 15 秒以上的片子必然超时。要么按上面写到 180000，要么让智能体改用 `render_storyboard` 分段 + `get_render` 轮询 `jobId`。

OpenClaw 跑在 **WSL** 里时路径、Chromium、systemd 常驻、日常更新流程都不一样，另见 [openclaw-wsl.md](openclaw-wsl.md)。

## 八、dsh（DeepSeek Harness）接入

dsh 的 MCP 不在 `mcpServers` 那种 JSON 里，而是一个 **profile 补丁层**：`~/.dsh/profiles/<profile>/cordis.patch.yml`，用 `@deepseek-ai/dsh-mcp-client` 插件声明 server。Desktop 版的 profile 名固定是 `desktop`。

```yaml
- insert:
    - id: mcp-video
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: mcp-video                  # 工具名会变成 mcp__mcp-video__render_video
        transport: stdio                       # dsh 只认 stdio 和 streamable-http
        command: 'E:/Program Files/nodejs/node.exe'
        args:
          - 'E:/ai/mcp-video/dist/index.js'
        env:
          VIDEO_MCP_BASE_URL: http://localhost:3000
          VIDEO_MCP_OUTPUT_DIR: 'E:/ai/mcp-video/renders'
        toolCallTimeoutMs: 180000              # 长片必须放大，默认撑不住
        startupTimeoutMs: 30000
        failOnStartupError: false              # 画布没起时别连整个 profile 一起挂
```

写入后**重启 DSH**（bundle 补丁只在启动时加载），日志里能看到 mcp-video 的 server 已注册。

### 直接吃 npm 包

不想要本地仓库时，把 `command`/`args` 换成 npx：

```yaml
        command: 'npx'
        args:
          - '-y'
          - '@dao-ai/mcp-video'
```

### 四个 dsh 专有坑

1. **Desktop profile 的 CLI 行为受限**：`dsh --profile desktop ...` 的 boot 和 config-dump 会被 CLI 拒绝，配置只能手改 YAML，或者在 Desktop 界面里改。
2. **`command` 要写真实系统 node 的绝对路径**。若在别的工具（比如豆包沙箱、workbuddy）里跑过 `where node`，拿到的可能是那个工具私有的 node，Desktop 启动时不存在，结果就是一个静默起不来的 server。
3. **`serverName` 决定工具前缀**：`mcp__<serverName>__<tool>`，只能 `[A-Za-z0-9_-]{1,32}`，改名字等于改所有工具名，别随手动。
4. **`failOnStartupError: true` 会让整个 profile 起不来**。画布 3000 没起时 mcp-video 本身仍能启动（只是渲染时报错），所以这里给 `false`；冒烟类是自洽的可以给 `true`。

验证：DSH 里让它「列出 mcp-video 提供了哪些工具」，能报出 6 个工具即通；再让它 `render_still` 出一帧看路径。
