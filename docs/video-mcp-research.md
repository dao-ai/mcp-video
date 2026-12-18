# 视频生成类 MCP 服务调研

> 写于 2026-12-17，服务于本仓库 `mcp-video/` 的后续演进。所有结论都标注了来源，方便你自己复核。

## 一、结论先行

1. **这个方向已经分成三条成熟路线**，不要混为一谈：
   - **代码渲染**（Remotion / HTML / HyperFrames）：画面由代码决定，可 diff、可复现、免费、适合讲解类与图文类内容；
   - **生成式 API**（Sora / 可灵 / Veo / 即梦）：一句话出素材，不可精确复现，按秒计费，适合真实感镜头与氛围素材；
   - **剪辑合成**（ffmpeg）：字幕、混音、裁切、转码，是所有路线的收尾工序。
2. **我们这套属于"代码渲染 + ffmpeg 编码"**，真正的差异化只有一点：**页面即画布 + 帧级确定性**。同类项目里"能渲染"的不少，但把「网页/React 组件当成可精确定位的帧序列」做成 MCP 的还很少，多数是"帮我渲染 Remotion 工程"或"帮我调 ffmpeg"。
3. **长任务必须做成异步**，这不是优化而是硬约束：
   - 协议层面，MCP 在 2025-11-25 版正式引入了**实验性 Tasks**（可轮询、可取回结果、有 `working / input_required / completed / failed / cancelled` 状态机）；
   - 实践层面，社区同类项目在自己的 README 里就直接承认「大渲染可能超出 MCP 客户端请求超时」。
   我们现在的 `waitSec → jobId → get_render` 是手工版 Tasks，方向对，后面应该升级到协议原生 Tasks。

## 二、协议层面：MCP 现在长什么样

- **最新正式规范是 2025-11-25**，此后没有更新版本，演进通过 SEP 与工作组进行（[规范首页](https://modelcontextprotocol.io/specification/2025-11-25)、[一周年发布说明](https://blog.modelcontextprotocol.io/posts/2025-11-25-first-mcp-anniversary/)）。
- **服务端三件套**：Tools（模型主动调用）、Resources（上下文数据）、Prompts（模板化工作流）。我们只用了 Tools + 一个指南 Resource，够用。
- **传输**：stdio（本地 IDE/CLI）与 Streamable HTTP（远程）是标准两种；早期社区常见的 HTTP+SSE 已被 Streamable HTTP 取代（[规范](https://modelcontextprotocol.io/specification/2025-11-25)）。
- **工具定义的关键字段**：`name` / `title` / `description` / `inputSchema`（JSON Schema）/ `outputSchema`（可选）/ `annotations` / `execution.taskSupport`（[tools 规范](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)）。
  - 这意味着两件我们还没做的事：**给工具补 `outputSchema`**（客户端可校验结构化结果），以及**声明 `execution.taskSupport`** 让支持 Tasks 的客户端自动走异步。
- **Tasks（实验性）**：请求方在 `tools/call` 里附带 task 信息，服务端立刻返回 `CreateTaskResult`（含 `taskId`、`status`、`pollIntervalMs`），之后用 `tasks/get`、`tasks/result`、`tasks/cancel` 操作（[Tasks 规范](https://modelcontextprotocol.io/specification/draft/basic/utilities/tasks)、[SEP-2663](https://modelcontextprotocol.io/seps/2663-tasks-extension)）。
- **扩展目录**里与视频相关的现成方向：`MCP Tasks`（Beta→Core，长任务）、`MCP Apps`（Stable，可在对话内嵌视频播放器等交互 UI）、`Server Cards`（Beta，HTTP 发现服务元数据）（[扩展概览](https://modelcontextprotocol.io/extensions/overview)）。

## 三、三条路线的对比

| 维度 | 代码渲染（我们） | 生成式 API | 剪辑合成 |
| --- | --- | --- | --- |
| 代表实现 | Remotion、HyperFrames、HTML+Playwright | Sora、可灵 v4、Veo 3.1、即梦小云雀 | ffmpeg / mcp-video(83 tools) |
| 画面可控性 | 像素级、逐帧确定 | 概率性，同一提示词结果不同 | 精确 |
| 可复现 / 可 diff | 是（代码即源） | 否（除非固定 seed 且平台支持） | 是 |
| 单条成本 | 只有电费 | 按秒计费，几毛到几块 | 几乎为零 |
| 典型时长 | 5 s ~ 数分钟 | 4 ~ 60 s（多数 5–10 s） | 任意 |
| 真实感 | 弱（除非混入实拍/AI 素材） | 强 | 取决于素材 |
| 生产耗时 | 逐帧渲染，CPU 全占 | 排队 1–10 分钟 | 秒级 |
| 适合什么 | 知识讲解、数据动画、UI 演示、模板化口播 | 空镜、转场、氛围、故事镜头 | 收尾与批处理 |

补充事实：可灵官方 API 明确说明"视频生成 1–5 分钟，必须异步：建任务 → 轮询"（[阿里云 Model Studio 文档](https://help.aliyun.com/en/model-studio/kling-video-generation-api-reference/)）；即梦小云雀生成 60 秒视频平均约 10 分钟（[火山引擎文档](https://www.volcengine.com/docs/85621/2359611)）。**生成式路线天然异步**，这也是为什么视频类 MCP 服务几乎都带 `*_get_task` 这类工具。

## 四、同类项目横评

| 项目 | 路线 | 工具面 | 亮点 | 差距/局限 |
| --- | --- | --- | --- | --- |
| **mcp-video**（PyPI，1.2.1） | 剪辑 + 代码渲染 | 83 个工具（FFmpeg 全流程 + 8 个 Remotion 工具） | 覆盖度最全：裁剪、拼接、字幕、转写、场景检测；提供 `remotion_to_mcpvideo` 一步渲染+后处理 | Python 版；工具爆炸后模型选择成本高；无"页面即画布"能力 |
| **@lifeng688/remotion-motion-mcp** | 代码渲染 | 10 个工具（建项目、读写文件、校验、预览、渲染） | 工程化最规范：路径穿越防护、10 项渲染前置检查、预览走 Remotion Studio | 只服务 Remotion 工作区；README 自认大渲染会超客户端超时 |
| **@remotion/mcp**（官方） | 文档 RAG | 检索 Remotion 文档 | 让智能体写对 Remotion API | 不渲染 |
| **Remocn MCP**（托管） | 组件目录 | 4 个只读工具 | 免费、免 key、无鉴权、Streamable HTTP | 明确不渲染、只返回文档与预览链接 |
| **techbysaurabh video-mcp** | HTML 滚动 + Remotion + HyperFrames | 3 个生成工具 | **旁白先出、时长反推画面**（TTS 时长驱动分镜，字幕零漂移）；同时支持三种引擎 | 依赖外部 `content.json` / `compose.mjs` 约定；重旁白轻画面控制 |
| **mcp-sora**（PyPI） | 生成式 | 10 个工具（文生/图生/角色/异步回调/批量查任务） | 异步任务与批量查询做得完整 | 纯 API 包装，无剪辑能力 |
| **NeuralSpace Veo MCP** | 生成式 | `generate_video / check_video / list_models / get_balance` | 极简四件套，含余额查询 | 同上 |
| **openmotion**（本机已在跑） | 项目式剪辑 | 资产库、项目、时间线、任务 | 有资产版本与生成溯源，接近专业 NLE 的 MCP 化 | 面向项目制，不适合"一次调用出一条片" |

对照下来我们的位置很清楚：**工具面窄但链路最短**——智能体写完页面，一次调用直接拿 MP4；代价是能力边界只在"代码能画出来的东西"。

## 五、我们现在的差距（逐条对照）

| 缺口 | 现状 | 影响 | 优先级 |
| --- | --- | --- | --- |
| 无旁白/字幕 | 只能混入现成音轨 | 抖音口播类内容还得靠外部链路 | P0 |
| 无 `outputSchema` | 只回文本 + resource_link | 客户端无法结构化校验 | P1 |
| 未声明 Tasks 能力 | 自建 jobId + 轮询工具 | 支持 Tasks 的客户端享受不到协议能力 | P1 |
| 只有 stdio | 本机独占 | 手机端/云端智能体用不了 | P1 |
| 无分镜/批量 | 单页单次 | 30 秒以上长片要人工拼 | P1 |
| 无资产库 | 帧序列即用即删 | 复渲染、二次剪辑缺素材 | P2 |
| 无 MCP Apps 播放器 | 只能给文件路径 | 对话里看不到片子 | P2 |

## 六、长任务的三层防御（重要）

1. **客户端层**：Claude Code 的 MCP 请求默认 60 s 超时，可用 `MCP_TIMEOUT` 调大。实测我们 6 s / 30fps 的片子要 36 s，30 s 的片子要 3 分钟——**一定会撞超时**。
2. **服务层**：`waitSec`（默认 40 s）先返回 `jobId`，客户端再 `get_render` 轮询。这是现在生效的方案，代价是多一轮对话。
3. **协议层**：升级到 Tasks。服务端声明 `tasks.requests.tools.call`，`tools/call` 带 task 信息时返回 `CreateTaskResult`，客户端用 `tasks/result` 取回，服务端可发 `notifications/tasks/status`。好处是**客户端自己会轮询**，不用模型来回问。

## 七、实测数据（1080×1920，本机）

| 环节 | 速度 | 备注 |
| --- | --- | --- |
| 单帧采集（JPEG q90，含定位+双 rAF 合成） | 130–160 ms | PNG 帧要 400 ms，慢 4–5 倍 |
| 多页面 / 多浏览器并行 | 更慢 | 双浏览器实测 250 ms/帧，退化明显 |
| `--disable-gpu` / 有头模式 | 更慢（210 / 173 ms） | 默认 headless + GPU 最优 |
| 编码（libx264 crf18 preset medium） | ≈45 ms/帧 | preset 换 veryfast 可再省一半，画质略降 |

推论：**渲染是 CPU 单线程瓶颈，靠并行没有收益**。真正的提速方向是「减少帧数」（降 fps、用静止合成）和「减少每帧代价」（简化页面、避免大图/模糊/阴影），而不是加机器。

## 八、演进路线建议

**P0（做内容必须有的）**
1. 旁白 + 字幕：TTS 先出声，用真实音频时长反推每个分镜的帧区间，字幕与语音同一份时间戳（学 `video-mcp` 的思路）；干跑 `@remotion/openai-whisper` 那类词级对齐也可以。
2. 分镜批量：`render_storyboard` 收 `[{page|html, duration, narration}]`，逐段渲染后 ffmpeg concat，一次调用出长片。

**P1（把工程做扎实）**
3. 补 `outputSchema`，结果同时给 `structuredContent`（路径、帧数、时长、码率、jobId）。
4. 升级 Tasks：保留 `get_render` 作为兼容路径，同时声明 `execution.taskSupport`。
5. Streamable HTTP 入口：同一份核心逻辑，加 `--http` 启动参数与 bearer key，方便手机端与云主机调用。
6. `render_video` 支持 `audioPath` 之外的 `audio: [{atSec, path}]` 多音轨定位，便于卡点。

**P2（拉开差异）**
7. 接上生成式素材：把 Sora / 可灵 / 即梦的短镜头当"素材源"，由页面负责排版、字幕、转场——即"AI 出素材 + 代码出结构"，这是目前没人做好的组合。
8. 资产库与版本：帧序列、成片、音频入库，支持 `re-render with same props`。
9. MCP Apps 播放器：对话里直接看片，不用离开客户端。

## 九、风险与坑

- **工具面膨胀**：mcp-video 做到 83 个工具，模型选错工具的概率显著上升。我们应坚持"少而深"，新增能力优先做成**参数**而不是新工具。
- **客户端兼容矩阵**：Tasks 仍是实验特性，不同客户端支持程度不一，必须保留同步 + 轮询的降级路径。
- **本机绑定**：stdio 服务吃本机 Chrome 与 CPU，渲染时别同时干重活；如果要给远程智能体用，得走 HTTP 并考虑云主机算力。
- **成本**：生成式路线按秒计费，建议在 MCP 层加 `dryRun` 估算与预算上限，避免智能体循环刷单。
- **合规**：AI 生成内容在国内平台需标识（即梦接口默认开明水印即为合规考虑），拼装生成式素材时要保留标识或走平台审核。
- **超时不是错误**：客户端报 timeout 时服务端可能仍在跑，重试会造成重复渲染——`requestId` 幂等要尽早加。

## 十、参考资料

- MCP 规范（2025-11-25）：https://modelcontextprotocol.io/specification/2025-11-25
- MCP Tools：https://modelcontextprotocol.io/specification/2025-11-25/server/tools
- MCP Tasks（实验）：https://modelcontextprotocol.io/specification/draft/basic/utilities/tasks ｜ SEP-2663：https://modelcontextprotocol.io/seps/2663-tasks-extension
- 扩展概览（Tasks / Apps / Server Cards）：https://modelcontextprotocol.io/extensions/overview
- mcp-video（PyPI）：https://pypi.org/project/mcp-video/1.2.1/
- remotion-motion-mcp：https://www.npmjs.com/package/@lifeng688/remotion-motion-mcp
- Remocn MCP：https://remocn.dev/docs/getting-started/mcp-server
- techbysaurabh video-mcp：https://lobehub.com/mcp/techbysaurabh-video-mcp
- mcp-sora：https://pypi.org/project/mcp-sora/2026.4.5.0/
- 可灵视频生成 API：https://help.aliyun.com/en/model-studio/kling-video-generation-api-reference/
- 即梦小云雀生视频：https://www.volcengine.com/docs/85621/2359611
