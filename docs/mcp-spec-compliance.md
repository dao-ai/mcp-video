# mcp-video 规范合规核对

- 核对时间：2026-12-18
- 规范基线：`modelcontextprotocol/modelcontextprotocol` @ tag `2026-07-28`（本地克隆 `E:\ai\_ref\mcp-spec`）
- 被核对对象：`E:\ai\mcp-video`（`@modelcontextprotocol/sdk` 1.32.2，`dist/index.js` 构建于 2026-12-17 21:55）
- 核对方式：读 `schema/2026-07-28/schema.ts` + `docs/specification/2026-07-28/**`；对编译产物做 stdio 实机探测

## 一、结论

服务端当前**实际运行在 2025-11-25 版本**，这是当前官方 TS SDK（最新 1.32.3）能到的最高版本，属于正常状态，不是缺陷。

实机探测证据：客户端以 `protocolVersion: "2026-07-28"` 发起 `initialize`，服务端回的是 `2025-11-25`：

```json
{"result":{"protocolVersion":"2025-11-25",
 "capabilities":{"tools":{"listChanged":true},"resources":{"listChanged":true}},
 "serverInfo":{"name":"nextjs-video-mcp","version":"0.1.0"}},"jsonrpc":"2.0","id":1}
```

按 2025-11-25 这条基线判断：**握手、能力声明、工具/资源清单、stdout 纯净度全部合格；progress token、annotations、`outputSchema`、错误返回、`instructions` 五项已于 2026-12-18 全部处理并逐项实测通过，本服务当前无可查的合规缺口。**

按 2026-07-28 基线判断：**不兼容**，差异集中在"无状态化"改造，但当前无任何官方 SDK 支持，现在动手没有意义。

## 二、逐项核对

### 2.1 对齐 2025-11-25 基线（当前生效版本）

| # | 检查项 | 规范要求 | 现状 | 判定 |
|---|---|---|---|---|
| 1 | stdio 传输 stdout 纯净 | stdout 只能有 JSON-RPC 帧 | 探测期间 stdout 无非 JSON 行；日志走 `console.error` | 通过 |
| 2 | `initialize` 响应 | 必须回 `protocolVersion`/`capabilities`/`serverInfo` | 三项齐全，版本协商正确降级 | 通过 |
| 3 | 能力与实现一致 | 声明了的必须实现 | 声明 `tools`/`resources`，两者均已注册；未声明 `prompts`/`logging` | 通过 |
| 4 | 工具名规范 | 1–128 字符、无空格与特殊字符、唯一 | 5 个工具全为 snake_case | 通过 |
| 5 | `inputSchema` | 必须是 `type: "object"` 的 JSON Schema | 均由 zod 生成，`type: object` + `properties` | 通过 |
| 6 | 工具错误 | 应返回 `isError: true` 的结果而非协议错误 | 显式分支返回 `isError`；抛异常由 SDK 兜底转成 `isError` 结果 | 通过（见 P2-1） |
| 7 | `resource_link` 结果 | 需 `uri`/`name`，可选 `mimeType`/`title`/`description` | 成片与静帧均返回，字段完整 | 通过 |
| 8 | 资源定义 | 需 `uri`/`name`，可带 `mimeType` | `nextjs-video://guide` 字段齐全 | 通过 |
| 9 | 进度通知 | **只能引用请求 `_meta.progressToken` 提供的 token**，且 `progress` 必须递增 | 已改为读 `extra._meta.progressToken`，无 token 不发 | 已修复 |
| 10 | 工具 `annotations` | 可选；客户端做安全判断时须视为不可信（除非服务端可信） | 5 个工具均已声明 hints | 已补 |
| 11 | `outputSchema` | 可选；声明了就必须同时给 `structuredContent` | `get_render` 已声明，三个状态分支均返回结构化结果 | 已补 |
| 12 | `tools/list` 顺序 | 应确定性（利于客户端缓存） | SDK 按注册顺序返回，稳定 | 通过 |
| 13 | `inputSchema` 的 `$schema` | 2025-11-25 未强制 | SDK 生成 `draft-07` | 通过（见 P2-2） |

### 2.2 对照 2026-07-28（前瞻，暂不适用）

| 变更 | 对本服务的影响 | 现状 |
|---|---|---|
| 取消 `initialize` 握手，改为每个请求 `_meta` 携带 `io.modelcontextprotocol/protocolVersion` | 需重写启动与请求入口 | 未实现 |
| 新增 `server/discover`（MUST） | 客户端探测会拿到 `-32601 Method not found`（已实测） | 未实现 |
| 所有结果必须带 `resultType`（`"complete"`/`"input_required"`） | 现结果无此字段，按规范"缺失视作 complete"仍可被接受 | 可容忍 |
| `tools/list` 等列表结果必须带 `ttlMs` + `cacheScope` | 现结果无这两个字段，属硬性不合规 | 未实现 |
| 移除 `ping`、`logging/setLevel`、`roots/list_changed` | 现由 SDK 应答 `ping`（实测返回 `{}`），2026 下会被删除 | 无需主动改 |
| 移除会话与 `Mcp-Session-Id` | 本项目是 stdio，无影响 | 无影响 |
| 任务能力迁出核心协议，改为 `io.modelcontextprotocol/tasks` 扩展 | 现工具带 `execution.taskSupport: "forbidden"`，属旧机制 | 升级时一并调整 |

**关键判断：** 官方 TS SDK 1.32.3（已从 npm 拉包确认）的 `SUPPORTED_PROTOCOL_VERSIONS` 仍只到 `2025-11-25`。在 SDK 跟进前，手工实现 `server/discover`、`resultType`、`ttlMs` 只会造出一个"半 2026"的服务，反而破坏现有客户端兼容。**结论是不动。**

## 三、修改记录（2026-12-18 已合入）

### P0-1 进度通知用了错误的 token（已修复）

`src/index.ts:240-248` 原实现：

```ts
onProgress: (done, total) => {
  job.progress = { done, total };
  if (done === total || done % Math.max(1, Math.round(total / 5)) === 0) {
    void extra?.sendNotification?.({
      method: "notifications/progress",
      params: { progressToken: extra?.requestId ?? id, progress: done, total },
    });
  }
},
```

规范原文（`docs/specification/2026-07-28/basic/patterns/progress.mdx`，该条在 2025-11-25 中相同）：

> Progress notifications **MUST** only reference tokens that were provided in an active request.

`requestId` 是 JSON-RPC 消息 id，不是 `progressToken`，两者语义不同；客户端会丢弃通知，严格实现甚至报错。另外，客户端没有请求进度时，服务端不应主动发。

改为（已合入）：

```ts
onProgress: (done, total) => {
  job.progress = { done, total };
  // 规范：只有客户端在 _meta.progressToken 里要了进度，才允许回通知
  const progressToken = extra?._meta?.progressToken;
  if (progressToken === undefined) return;
  const step = Math.max(1, Math.round(total / 5));
  if (done !== total && done % step !== 0) return;
  void extra.sendNotification({
    method: "notifications/progress",
    params: { progressToken, progress: done, total, message: `采集 ${done}/${total} 帧` },
  });
},
```

顺带补了 `message` 字段（规范中为 SHOULD）。

### P1-1 补工具 annotations（已补）

`annotations` 在 2025-11-25 中是可选字段，但 `readOnlyHint` / `destructiveHint` 直接决定宿主是否弹确认框。原先 5 个工具全裸，`list_renders` 这种纯读操作每次都要用户点确认。规范同时提醒客户端"**MUST** consider tool annotations to be untrusted unless they come from trusted servers"，所以标注不会带来安全豁免，只是让宿主判断更准。

实际合入的标注：

```ts
// check_dev_server
{ readOnlyHint: true, idempotentHint: true, openWorldHint: true }
// get_render
{ readOnlyHint: true, idempotentHint: true }
// list_renders
{ readOnlyHint: true, idempotentHint: true }
// render_video / render_still
{ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
```

`render_video` 会写磁盘、会启动 Chrome，不能标 `readOnlyHint`；`check_dev_server` 要打网络所以 `openWorldHint: true`，其余两个只读本地状态。

### 修复后实测

`npm run build` 通过，重新探测结果：

```
- check_dev_server: {"readOnlyHint":true,"idempotentHint":true,"openWorldHint":true}
- render_video: {"readOnlyHint":false,"destructiveHint":false,"idempotentHint":false,"openWorldHint":true}
- get_render: {"readOnlyHint":true,"idempotentHint":true}
- render_still: {"readOnlyHint":false,"destructiveHint":false,"idempotentHint":false,"openWorldHint":true}
- list_renders: {"readOnlyHint":true,"idempotentHint":true}

带 progressToken 调用：
{"progressToken":"audit-token-1","progress":2,"total":10,"message":"采集 2/10 帧"}
{"progressToken":"audit-token-1","progress":4,"total":10,"message":"采集 4/10 帧"}
{"progressToken":"audit-token-1","progress":6,"total":10,"message":"采集 6/10 帧"}
{"progressToken":"audit-token-1","progress":8,"total":10,"message":"采集 8/10 帧"}
{"progressToken":"audit-token-1","progress":10,"total":10,"message":"采集 10/10 帧"}

不带 progressToken 调用：收到 progress 通知 0 条
```

token 回传、递增、终值、无 token 静默，四条都符合规范。

### P1-2 给 `get_render` 加 `outputSchema`（已补）

轮询场景让模型读文本解析 `⏳/🎬` 状态并不可靠。现在声明了 `outputSchema` 并同步返回 `structuredContent`，客户端能直接拿到结构化状态：

```ts
outputSchema: {
  jobId: z.string(),
  status: z.enum(["running", "done", "error"]),
  progress: z.object({ done: z.number(), total: z.number() }),
  frames: z.number().optional(),
  sizeBytes: z.number().optional(),
  elapsedSec: z.number().optional(),
  outputPath: z.string(),
  url: z.string(),
  error: z.string().optional(),
},
```

三点实现约束：

1. 声明了 `outputSchema` 就必须同时返回 `structuredContent`，否则 SDK 抛 `InvalidParams`。`running` / `done` 两个分支都带了。
2. `isError: true` 时 SDK 跳过输出校验，所以"任务不存在"仍走 `isError`，不需要硬凑结构。
3. 可选字段值是 `undefined`，JSON 序列化时自动省略，不影响 zod 校验。

实测（done / running / 不存在三种状态）：

```
=== get_render（done）===
{"jobId":"rmxsp0ufx","status":"done","progress":{"done":10,"total":10},
 "frames":10,"sizeBytes":3801,"elapsedSec":4.6,
 "outputPath":"...\\schema-check-1797580509981.mp4","url":"file:///.../inline-....html"}
内容块类型: text,resource_link

=== get_render（running）===
{"jobId":"rmxsp19be","status":"running","progress":{"done":0,"total":240},
 "outputPath":"...\\running-check-1797580529258.mp4","url":"file:///.../inline-....html"}

=== get_render（不存在的 id）===
isError: true | text: 找不到任务 r_nope，可能已过期。用 list_renders 看成片。
```

`tools/list` 里 `get_render` 的 `outputSchema` 已正确导出为 JSON Schema，`required` 为 `jobId/status/progress/outputPath/url`。

### P2 收尾项（1、3 已处理，2 无法通过改变代码解决）

1. **错误文案统一（已做）**：新增 `toolError()` / `errorMessage()` 两个小工具，5 个工具的异常路径全部改成显式返回 `isError` 结果，公文式引导语由工具自己写，不再依赖 SDK 的裸异常包装。
2. **`$schema: draft-07`（不改）**：这个字段由 SDK 内 `zod-to-json-schema` 固定产出，`registerTool` 没有透传入口。draft-07 在 2025-11-25 与 2026-07-28 下都可被接受（2026-07-28 只是把允许的关键字放开到 2020-12），强行改反而要绕过 SDK 的 schema 生成。留着。
3. **服务端 `instructions`（已加）**：把三步出片流程和"画面必须由 `t` 纯函数推导"的约定前置到握手阶段，客户端不必先读 resource 就知道怎么用。

实测：

```
=== initialize.instructions ===
把 Next.js 页面渲染成 MP4 的服务。出片流程固定为三步：
1. check_dev_server 确认 http://localhost:3000 在跑（没跑先 npm run dev）；
2. render_still 出一帧让用户确认构图；
3. render_video 出片，超时返回 jobId 时用 get_render 轮询，成片在 renders 目录，可用 list_renders 找。
页面需暴露 window.__seek(tMs) 并由 t 纯函数推导画面，不要用 setTimeout / Date.now / Math.random 驱动视觉。

=== render_video 同时给 page 和 html ===
isError: true
❌ 参数不合法：page 和 html 只能二选一。

=== render_still 目标打不开 ===
isError: true
❌ 静帧渲染失败（http://localhost:3000/definitely-not-exist）：page.goto: net::ERR_CONNECTION_REFUSED ...
常见原因：Next.js 服务没起（先跑 npm run dev）、waitSelector 等不到元素、Chrome 未安装。
```

一个实现细节：`instructions` 是 `McpServer` 构造函数的**第二个**参数（`new McpServer(serverInfo, { instructions })`），塞进第一个参数 TS 直接报错。

## 四、复现方式

```powershell
# 规范仓库（浅克隆，只看 2026-07-28 这个 tag）
git clone --depth 1 --branch 2026-07-28 https://github.com/modelcontextprotocol/modelcontextprotocol.git E:\ai\_ref\mcp-spec

# 协议探测（临时脚本，不入库）
node C:\Users\Lenovo\AppData\Local\Temp\mcp-audit\probe.mjs
node C:\Users\Lenovo\AppData\Local\Temp\mcp-audit\raw.mjs
node C:\Users\Lenovo\AppData\Local\Temp\mcp-audit\probe2.mjs   # 验证 annotations 与 progress token
node C:\Users\Lenovo\AppData\Local\Temp\mcp-audit\probe3.mjs   # 验证 outputSchema 与 structuredContent（done 态）
node C:\Users\Lenovo\AppData\Local\Temp\mcp-audit\probe4.mjs   # 验证 running 态的结构化输出
node C:\Users\Lenovo\AppData\Local\Temp\mcp-audit\probe5.mjs   # 验证 instructions 与统一错误返回
```

核对规范原文的入口：

- `schema/2026-07-28/schema.ts`：类型定义唯一权威源
- `docs/specification/2026-07-28/changelog.mdx`：版本间差异
- `docs/specification/2026-07-28/server/tools.mdx`：工具语义与结果结构
- `docs/specification/2026-07-28/basic/patterns/progress.mdx`：进度通知
- `docs/specification/2025-11-25/`：当前实际生效版本