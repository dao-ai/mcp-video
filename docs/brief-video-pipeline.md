# 晨报视频流水线：机枢日报 → 竖版成片

把 ainews 每天 10:11 产出的 `公众号/<date>-机枢日报.md` 转成一条 1080x1920 竖版视频，全程本地、不调生成式模型、零 token 成本。

## 一、为什么复用日报而不是直接读三源

| 方案 | 需要做的事 | 风险 |
|---|---|---|
| 直接读 TrendRadar / Horizon / last30days 三源 | 自己写去噪、合并同事件、口语化改写 | 与飞书卡、日报重复劳动；口径可能打架，同一天出现两种说法 |
| 读 09:25 的 last30days 简报 | 题材单一，只有近 30 天视角 | 覆盖不了当天硬新闻 |
| **读 10:11 的机枢日报 md（采用）** | 只做结构化解析 | 日报本身已由人工规则约束：只 AI 话题、面向普通读者、术语简化、去重过；视频与公众号同源，不会自相矛盾 |

日报结构稳定，是本项目能自动化的前提：`# 标题` → 导语段 → 5 个 `## N. 小标题` 小节 → `## 速览` 列表 → `## 一句判断` → 免责声明。

## 二、链路

```
10:11  豆包定时任务 → 公众号/2026-12-18-机枢日报.md
10:30  Windows 计划任务 McpVideo-BriefVideo
         ↓ scripts/render-brief.ps1
         ├─ scripts/brief-json.mjs  解析 md → data/brief-<date>.json + data/brief-latest.json
         │     · 标题、导语（≤40 字）、5 条 {序号, 小标题, 结论≤26 字, 细节≤66 字}、一句判断、免责
         │     · 同时算出 durationSec（开场 5.2 + 每条 5.2 + 结尾 6.4）
         ├─ 确保 http://localhost:3000 在线（不在就拉起 E:\ai\nextjs 的 dev server）
         └─ node dist/index.js render --page /render/brief --duration auto
               └─ renders/brief-<date>-<时间戳>.mp4
```

关键设计：**时长由数据侧算好写进 JSON，页面读它，CLI 用 `--duration auto` 读页面**（页面暴露 `window.__meta.durationSec`）。条目数变化时三处不会漂移，只有 `brief-json.mjs` 是唯一真相。

## 三、页面与画面

- `E:\ai\nextjs\src\app\render\brief\page.tsx`：服务端组件，`await connection()` 后每次请求现读 `data/brief-latest.json`（Next 16 开了 `cacheComponents`，不能用 `export const dynamic`，动态边界必须走 Suspense + connection）。
- `brief-scene.tsx`：客户端组件，暴露 `window.__seek(tMs)`，全部画面由 `t` 纯函数推导，无 setTimeout / Date.now / 随机数，所以能逐帧复现。
- 镜头节奏（共 37.6s，5 条时）：

| 段落 | 时长 | 画面 |
|---|---|---|
| 开场 | 5.2s | 品牌条 + 日期、`AI 每日要闻`、大标题（84px）、强调线、导语、`今日 5 条要闻 · 38 秒看完` |
| 每条要闻 | 5.2s × N | 大号序号 01–05、小标题（70px）、强调线、结论行（44px 粗）、细节段（34px 灰）、底部进度条 |
| 结尾 | 6.4s | `一句判断` + 正文（48px）、关注引导、免责声明 |

字体按用户老花眼需求放大：正文最小 34px，标题 70–84px；同时靠字数上限控制换行，不靠自动缩放。

## 四、命令

```powershell
# 只解析数据和时长，不出片（几秒）
node E:\ai\mcp-video\scripts\brief-json.mjs --date 2026-12-18

# 手动出片（Next.js dev server 需先 npm run dev）
node E:\ai\mcp-video\dist\index.js render --page /render/brief --duration auto --fps 30 --size vertical --name brief-2026-12-18

# 一条命令跑完整条链（自己管 dev server、写去重锁、记日志）
powershell -NoProfile -ExecutionPolicy Bypass -File E:\ai\mcp-video\scripts\render-brief.ps1
powershell ... -File ...\render-brief.ps1 -Date 2026-12-17 -Force   # 补出/重出
powershell ... -File ...\render-brief.ps1 -DryRun                    # 只解析，不出片
```

## 五、运维与失败处理

- 去重锁：`logs/.brief-video-<date>.done`（内容 `日期<TAB>成片路径`），有锁直接跳过；`-Force` 强制重出。
- 日志：`logs/brief-video-<yyyyMMdd>.log`，UTF-8 无 BOM，用 `[IO.File]::AppendAllText` 追加。
- 退出码：`0` 成功或已出过；`3` 缺日报（等下一轮/人工补）；`4` 渲染或依赖失败；`5` 找不到 node。
- 依赖：node（脚本按 `Get-Command node` → `E:\Program Files\nodejs\node.exe` 探测，因为交互 shell 里的 `node` 是沙箱运行时，服务账户下不可用）、ffmpeg 在 PATH、Chrome 由 MCP 自动探测。
- dev server 由脚本按需拉起、出片后关掉（`-KeepServer` 可保留）；已在线则直接复用，不重启。

## 六、实测

| 项 | 数值 |
|---|---|
| 成片 | 37.6s / 1080x1920 / 30fps / H.264 crf18 / 4.6 MB |
| 采集 | 1128 帧，约 140ms/帧（首轮页面首次编译时会明显更慢，稳定后 110–150ms） |
| 编码 | libx264 medium，约 20–30s |
| 单次总耗时 | 162s |
| 成本 | 0（无 API、无模型调用） |

## 七、下一步可选项

1. **配音与口播字幕**：TTS 先出声 → 用真实音频时长反推每段帧区间（当前每段固定 5.2s）。要先定用哪个 TTS（豆包语音/本地 piper）和是否逐句对齐。
2. **配乐**：把 `--audio` 指向一段固定 BGM，自动 loop 到片长，混成单轨。
3. **投放**：成片目前落在 `renders/`；要自动推飞书/公众号/抖音，需要另加发布环节（飞书消息必须含「热点」关键词，且不要和晨报双卡混发）。
4. **封面**：`node dist/index.js still --page /render/brief --at 1.5` 可直接出竖版封面图，和公众号封面套同一套视觉。
