# v0.16.0 发版说明

记录时间：2026-12-23

一句话总结：**外部站点的页面现在也能在导出前预览里逐帧定位了——预览壳搬到场景子域名上，iframe 与壳同源，拖动时间轴就能调用页面的 `window.__seek`。**

---

## 一、结果速览

| 项目 | 结果 |
|---|---|
| 版本 | `0.16.0`（minor，新增同源代理能力与环境变量） |
| 新增模块 | `src/scene-proxy.ts`（重写）、`test/http-scene-proxy.test.ts` |
| 验证 | typecheck / lint / build / test **171/171** 全通过 |
| 实测环境 | Next.js 16.5.3 + Turbopack，mcp-video HTTP 模式 3011 |
| 发布 | tag `v0.16.0` 触发 GitHub Actions，`--provenance` 发布 |

## 二、三件事

### 1. 外部页面的同源代理：走子域名，不走子路径

`preview_scene` 指向 http(s) 站点时，`/scene/<id>` 会 302 到 `http://<id>.scene.localhost:<端口>/__preview`，页面本身在该子域名上按**原站路径原样透传**，HTML 一个字不改：

- 与预览壳同源 → `contentWindow.__seek` 直接可调，时间轴拖到哪一帧画面就到哪一帧
- 路径形状不变 → Next dev 的客户端路由照常认路，hydration 正常，HMR 的 WebSocket 一并转发
- 子域名只服务已登记的那一个场景（`previewId` 是随机 UUID），Host 解析不到会话即 404；`/__preview` 仍需令牌
- `VIDEO_MCP_SCENE_PROXY=0` 关闭，退回「外部站点嵌原地址、跨源只改时钟」

子路径方案（`/scene/<id>/proxy/<原路径>`）已实测放弃：它需要改写 HTML 里的 `/_next/`、`url(/` 前缀，而 dev 客户端按 `location.pathname` 认路由，路径被塞前缀后就不启动 hydration——把代理后的 HTML 与源站归一化比对到逐字节等价，依然不挂载。

### 2. 预览状态改四态 + 加载期不误报

状态栏分：可逐帧定位 / 页面未暴露 `__seek` / 与预览壳跨源 / `__seek` 调用抛错，文案与 `data-state` 一一对应。

iframe `load` 到 `__seek` 挂上之间有 hydration 空窗，此前会闪一条「未暴露 "警告；现在先进入探测态（不显示告警），每 200 ms 复探，出现即转正常，4 秒仍没有才算未暴露。

### 3. HTTP 多会话（上个批次收口）

每会话一套 server + transport（按 `mcp-session-id` 分桶），客户端重启后直接重连；异常退出不发 `DELETE` 的会话按空闲时长回收（`VIDEO_MCP_SESSION_IDLE_MS`，默认 1 小时）。

## 三、实测数字

| 场景 | 结果 |
|---|---|
| `/scene/<id>` | 302 → `<uuid>.scene.localhost:3011/__preview?token=…` |
| 子域名上的页面 | 200，`/render/demo` 原路径，14774 字节 |
| iframe 内 `__seek` | `function`（同源可读） |
| 时间轴拖到 2 s | 画面文字 `0.00 s` → `2.01 s`，console 错误 0 |
| 预览壳无令牌 / 未知场景 | 401 / 404 |
| 关代理（`VIDEO_MCP_SCENE_PROXY=0`） | 退回「跨源」提示，文案正确 |
| 第二个 MCP 会话 `initialize` | 200，19 个工具，`preview_scene` 正常 |
| 自动化测试 | 171 例（新增 6 例 HTTP 路由，含令牌不泄漏断言） |

## 四、注意

- **`*.localhost` 只在「浏览器 + 同一台机器」成立**：手机、云主机、他人电脑访问会解析到自己身上。这类场景请用内联 HTML / `file:///`，或把服务放到自有域名下。
- **只接管相对路径请求**：页面里写死绝对地址的资源或接口仍直连源站，跨源时会被 CORS 挡；不改写 HTML 是刻意的（改写会重新踩 hydration 的坑）。
- **不做限流、不走 `ALLOWED_HOSTS` 白名单**：一次页面加载几十个子请求，逐条计数会把正常预览打成 429；范围靠「已登记会话 + UUID + 30 分钟过期」收敛。
- **不转发令牌**：`authorization` 被剥离，`referer` 改写成源站自身；浏览器 `cookie` 仍原样转发给源站，公网部署前请自行评估。
- 历史里保留了子路径方案的 WIP 提交 `4d075a7`（已推送过，未改写历史），仅作决策留痕。

## 五、相关链接

- npm：https://www.npmjs.com/package/@dao-ai/mcp-video/v/0.16.0
- 完整变更：`CHANGELOG.md` 的 `[0.16.0]` 段
- 用法：`README.md` 的「导出前的源页面预览」一节
