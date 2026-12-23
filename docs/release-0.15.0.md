# v0.15.0 发版说明

记录时间：2026-12-23

一句话总结：**出片前多了一道「先问 dev server」的关卡——服务地址自动跟随 `next dev`，编译不过的页面一个帧都不采。**

---

## 一、结果速览

| 项目 | 结果 |
|---|---|
| 版本 | `0.15.0`（minor，新增能力与环境变量） |
| 新增模块 | `src/dev-server.ts`、`src/next-mcp.ts`、`src/page-audio.ts`、`src/scene-preview.ts` |
| 验证 | build / lint / test **159/159** 全通过 |
| 实测环境 | Next.js 16.5.3 + Turbopack |
| 发布 | tag `v0.15.0` 触发 GitHub Actions，`--provenance` 发布 |

## 二、三件事

### 1. 服务地址先读 `.next/dev/lock`

`resolveBaseUrl()` 变成三级：`VIDEO_MCP_BASE_URL` > 存活的 `.next/dev/lock` > `http://localhost:3000`。

- `next dev -p 4100`、端口被占自动换端口、`--hostname 0.0.0.0` 都不用手配环境变量
- 只有 lock 里的 **pid 还活着**才采用；残留 lock 回落默认端口并说明「pid 已退出」
- 向上逐级找项目，也认得 `<repo>/site`；新增 `VIDEO_MCP_NEXT_APP_DIR`
- 只读 lock，不启停、不杀用户的 dev server

### 2. 渲染前编译预检（`/_next/mcp`）

`render_video` / `render_still` / `render_storyboard` 与 CLI `render` / `still` 采集前先 `compile_route`，不可用时退回 `get_compilation_issues`。

- error 级问题 → 立刻中止，返回 `文件:行:列 + 标题 + 代码帧`
- warning 只提示；路由不存在提示「会 404」但不阻断
- 端点不可用（旧版 / 未开开关 / 网络抖动）→ 静默跳过，绝不挡住正常出片
- `VIDEO_MCP_SKIP_PREFLIGHT=1` 可整天关掉，`dryRun` 不触发

### 3. 顺带带出上个批次的成果

页面 Web Audio 音效（`pageAudio`，换时钟进成片）与导出前 Web 预览（`preview_scene`）此前只在工作区，这次一并入库。

## 三、实测数字

| 场景 | 结果 |
|---|---|
| 正常路由预检 | 302 ms，`ok`，随后静帧正常出图（exit 0） |
| 故意 `import` 不存在模块 | 119 ms 返回 `Module not found` + 出错行，CLI exit 1，浏览器未启动 |
| 修好后同一命令 | 正常出帧，预检不误伤 |
| 真实残留 lock（12/19 的 pid 已死，3000 被别的应用占着） | 识别为残留并给出说明 |

## 四、注意

- 需要在 Next 项目里打开 `experimental: { mcpServer: true }`，`/_next/mcp` 才存在；不开就一直走「跳过预检」的老路
- `_` 开头的目录是 App Router 的私有目录，不会进路由表（做错误页验证时踩到过一次）
- 发版仍走 GitHub Actions：本地 `npm publish` 拿不到 OIDC，产不出 provenance

## 五、相关链接

- npm：https://www.npmjs.com/package/@dao-ai/mcp-video/v/0.15.0
- 完整变更：`CHANGELOG.md` 的 `[0.15.0]` 段
- 用法：`README.md` 的「服务地址」「编译预检」两节
