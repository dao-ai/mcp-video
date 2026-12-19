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
         │     · 标题、导语（≤40 字）、5 条 {序号, 小标题, 结论句, 细节句}、一句判断、免责
         │     · 一律按整句收尾，不出省略号（截断的半句会让 TTS 念出残句）
         ├─ scripts/narrate.mjs     edge-tts 合成旁白（每段一个 mp3）
         │     · 用真实音频时长反推每段镜头时长 → 写回 blocks[]（startSec / durationSec）
         │     · 每段补静音对齐后拼成整轨 data/narration-<date>.m4a
         ├─ 确保 http://localhost:3000 在线（不在就拉起 site 的 dev server）
         └─ node dist/index.js render --page /render/brief --duration auto --audio <旁白>
               └─ renders/brief-<date>-<时间戳>.mp4
```

关键设计：**时长由数据侧算好写进 JSON，页面读它，CLI 用 `--duration auto` 读页面**（页面暴露 `window.__meta.durationSec`）。条目数、语速变化时三处不会漂移，`narrate.mjs` 产出的 `blocks[]` 是唯一真相。

## 二·五、旁白与对口字幕

- TTS 用 **edge-tts**（微软 Edge 的朗读接口，`msedge-tts` npm 包）：免费、无需 key、中文音色好，直连可用（`speech.platform.bing.com` 在本机可达）。默认 `zh-CN-XiaoxiaoNeural`，语速 `+10%`；换音色/语速改环境变量 `BRIEF_VOICE` / `BRIEF_VOICE_RATE` 或脚本参数。
- 念什么：开场念「标题 + 导语」，每条念「小标题 + 结论句」，结尾念「一句判断」。**屏幕上显示的正是这几句**，所以画面本身就是逐句对口字幕，不需要另叠字幕轨。
- 每段镜头时长 = 音频时长 + 0.6s（开场/结尾 +0.9s），最短 2.8s；`blocks[i].startSec` 是累计值。整轨旁白按同样边界补静音拼接，音画严格同长（实测 70.07s vs 70.07s）。
- 旁白失败不阻断出片：`render-brief.ps1` 记日志后自动退回纯字卡版（旧固定节奏 5.2s/段）；要主动关掉用 `-NoVoice`。
- **按时长反算语速**：`narrate.mjs --target <秒>` 先按基础语速整段合成一遍，用真实语音总长（减去每段呼吸位）算出需要的提速比例，再整段重合成；若实测偏离目标超过 2.5s 会自动再校一次。实测这条稿子：语音 65.26s / 成片 70.07s，`--target 55` 反算出 `+40%`，实际出 56.14s（仍在校对容差内，没触发二次校正）。流水线用 `-TargetSec 55` 传入，抖音未认证号限 1 分钟时会用到。`+40%` 已经偏快，想稳一点用 `-TargetSec 58`（约 `+30%`）。

## 二·六、背景音乐

- 音源：`assets/bgm/tech-news.m4a`（72s，AAC 48k 立体声）。原创生成、无版权风险，风格是克制的科技资讯垫音（低频铺底 + 轻脉冲 + 钢琴点缀，约 92 BPM，无旋律钩子），可直接循环。原始生成版保留为 `tech-news-raw.m4a`。
- **必须先压平动态**：生成出来的曲子是慢热结构——前 20s 只有 −32dB、到 44s 才爬到 −20dB，直接垫进去会「44 秒才听见音乐」。用 `dynaudnorm` 压平后再进混音：
  `ffmpeg -i tech-news-raw.m4a -af "dynaudnorm=framelen=250:gausssize=9:peak=0.85:maxgain=8:targetrms=0.18:compress=2" -c:a aac -b:a 192k -ar 48000 tech-news.m4a`
  压平后全程均值稳定在 −17dB ±2，各时间点起伏不超过 5dB。新曲入库前先跑一遍分段 `volumedetect`（0/5/10/…/68s），确认没有爬坡。
- 混法：`encodeFrames` 用 `-stream_loop -1` 循环铺满，`aformat` 强制 48k/立体声后 `volume=0.25`，与人声 `amix=inputs=2:duration=first:normalize=0`，**混成一条音轨**，不做双轨。片头 1.5s 淡入；已知精确时长时（`trimSec`）末尾 2.5s 淡出。
- 增益口径（实测校准，别照抄「−18dB」）：压平后的 BGM 均值 −17dB，按默认 `0.25`（−12dB）垫进去落到约 −29dB，比人声（均值 −23dB）低 6–9dB；嫌吵降到 `0.18`，要更明显用 `0.35`。注意源文件换了增益就得重算——旧版未压平的曲子均值只有 −22.9dB，0.25 只到 −35dB，前段基本听不见。
- 归一化关掉（`normalize=0`）是关键：开默认 normalize 时 amix 会自动把两路各降一半，人声会被 BGM 拖低 6dB。
- 参数：CLI `--bgm <路径> --bgm-volume 0.25`；MCP `render_video` 的 `bgmPath` / `bgmVolume`；流水线脚本 `-NoBgm` 关掉、`-BgmVolume 0.25` 调节、`-BgmPath` 换曲。
- 音量校验：`ffmpeg -i x.mp4 -af volumedetect -f null NUL`。带 BGM 后人声成片 mean 仍约 −23dB、max −5dB 左右（垫乐只抬高零点几 dB，说明确实压在下面且没削顶）。

## 二·七、竖版封面

- 页面：`E:\ai\mcp-video\site\src\app\render\cover\page.tsx`，纯静态一屏（无动画、无时间轴），读同一份 `data/brief-latest.json`，出 `1080x1920`。
- 版面顺序：品牌条 + 日期 → `AI 每日要闻` → 大标题（92px）→ 强调线 → 导语 → 01–05 五条小标题 → 「一句判断」引文 → 底部 `今日 5 条要闻 · N 秒听完` + 免责声明。
- 不改用开场动画帧当封面，原因有三：那一帧底部带进度条和 `01 / 70s`、导语是被截断的 40 字（带省略号）、版面靠中偏下留白不均。封面页单独排版，导语和判断句都去了尾巴省略号。
- 出图：`node dist/index.js still --page /render/cover --size vertical --name brief-<date>-cover`，1 次截图约 2 秒。
- 已接进流水线：`render-brief.ps1` 出片后自动出封面，写进同一个锁文件（第二行 `cover<TAB>路径`）；封面失败只记日志，不影响成片。

## 二·八、推送（飞书）

- 脚本：`scripts/push-brief.mjs`，出片后自动跑，两件事一起做：
  1. **发消息**：`lark-cli im +messages-send --video <成片> --video-cover <封面>`，直接在你的飞书里出现一条可播放的视频消息（不是链接）。默认发给本人（`ou_490ab92fa6b44944790712e859761345`，大鼻子），带 `--idempotency-key brief-<date>` 防重复；要发群用 `--to oc_xxx` 或环境变量 `BRIEF_PUSH_TO`。
  2. **归档**：`lark-cli drive +upload` 把成片和封面传进飞书云盘根目录，拿到长期链接写进锁文件（`push<TAB>url`），方便以后回看和转发。
- 两个坑：
  - `lark-cli` 只接受 **cwd 相对路径**（绝对路径和 `..` 会被判 unsafe），所以脚本 `spawnSync` 时 `cwd` 设成文件所在目录，只传文件名。
  - 它往外打进度行（`uploading video: ...`）再打 JSON，解析要取第一 `{` 到最后 `}` 之间的内容。
- 失败不影响成片：`push-brief.mjs` 返回结构化 JSON（`message.error` / `archive.*.error`），PS 侧只记日志。`-NoPush` 关掉，`--no-message` 只归档，`--no-archive` 只发消息。
- 抖音：没有走这条路。抖音发布得走开放平台的应用授权 + 上传权限，本机装的开放 CLI 只做数据查询（作品列表、文本、收藏），没有发布接口，硬做要另建应用审核，先不碰。

## 二·九、发布包（手动发抖音/视频号）

- 脚本：`scripts/publish-pack.mjs`，产出 `publish/<date>-<platform>/` 一个文件夹 + 同名 zip：
  - `video.mp4`（成片）、`cover.png`（竖版封面）
  - `title.txt`（**≤30 字**，超长按第一个逗号截断，抖音标题框限制）
  - `desc.txt`（结论句 → 5 条清单 → 一句判断 → 固定口播 CTA → 8 个以内话题标签）
  - `发布说明.md`（上传步骤、注意点、文案预览）
- 标题/标签怎么来的：标题取 `brief.title`；标签 = 固定 4 个（`AI`/`人工智能`/`科技资讯`/`机枢漫笔`）+ 当天标题和清单里命中的实体（英伟达、GPU、存储芯片、通义、具身智能等，表在脚本 `ENTITY_TAGS`），去重后取前 8 个。
- 流水线里默认生成：`render-brief.ps1` 出片后自动跑 `--zip`，包路径写进锁文件 `pack` 行；`-NoPack` 关掉。
- 两个坑：
  - **封面必须跟着当前时长重新出**：`--target 55` 那版如果沿用 70 秒的封面，图上会写「70 秒听完」，和视频对不上。流水线里封面本来就出在同一轮，天然一致；手动打包时注意别拿旧图。
  - PowerShell 不会给原生命令展开通配符，`--cover renders\x-cover-*.png` 会原样传进去导致封面静默丢失。现在封面缺失会打 `⚠` 警告，不再静默跳过。

## 三、页面与画面

- `E:\ai\mcp-video\site\src\app\render\brief\page.tsx`：服务端组件，`await connection()` 后每次请求现读 `data/brief-latest.json`（Next 16 开了 `cacheComponents`，不能用 `export const dynamic`，动态边界必须走 Suspense + connection）。
- `brief-scene.tsx`：客户端组件，暴露 `window.__seek(tMs)`，全部画面由 `t` 纯函数推导，无 setTimeout / Date.now / 随机数，所以能逐帧复现。取当前镜头用 `blocks` 的 `startSec/durationSec` 二分，进入动画在每段开头 0.28 内完成。
- 镜头节奏（有旁白时由音频决定，下面是 5 条要闻的实测值，共 70s）：

| 段落 | 时长 | 画面 |
|---|---|---|
| 开场 | 9.4s | 品牌条 + 日期、`AI 每日要闻`、大标题（84px）、强调线、导语、`今日 5 条要闻 · 70 秒听完` |
| 每条要闻 | 6.9–13.4s | 大号序号 01–05、小标题（70px）、强调线、结论句（44px 粗）、细节段（34px 灰）、底部进度条 |
| 结尾 | 11.4s | `一句判断` + 正文（48px）、关注引导、免责声明 |

字体按用户老花眼需求放大：正文最小 34px，标题 70–84px；同时靠字数上限控制换行，不靠自动缩放。

## 四、命令

```powershell
# 只解析数据（几秒）
node E:\ai\mcp-video\scripts\brief-json.mjs --date 2026-12-18

# 单独做旁白（约 40s，7 段）
node E:\ai\mcp-video\scripts\narrate.mjs --date 2026-12-18
node E:\ai\mcp-video\scripts\narrate.mjs --voice zh-CN-YunxiNeural --rate +18%

# 手动出片（Next.js dev server 需先 npm run dev）
node E:\ai\mcp-video\dist\index.js render --page /render/brief --duration auto --audio E:\ai\mcp-video\data\narration-2026-12-18.m4a --bgm E:\ai\mcp-video\assets\bgm\tech-news.m4a --bgm-volume 0.12 --name brief-2026-12-18

# 一条命令跑完整条链（解析 → 旁白 → 起服务 → 出片 → 写锁 → 记日志）
powershell -NoProfile -ExecutionPolicy Bypass -File E:\ai\mcp-video\scripts\render-brief.ps1
powershell ... -File ...\render-brief.ps1 -Date 2026-12-17 -Force   # 补出/重出
powershell ... -File ...\render-brief.ps1 -DryRun                    # 只解析，不出片
powershell ... -File ...\render-brief.ps1 -NoVoice                   # 出纯字卡版
powershell ... -File ...\render-brief.ps1 -NoBgm                     # 不垫 BGM
powershell ... -File ...\render-brief.ps1 -BgmVolume 0.18            # 调 BGM 大小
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
| 成片 | 70.1s / 1080x1920 / 30fps / H.264 crf18 + AAC 128k |
| 旁白 | edge-tts 7 段，zh-CN-XiaoxiaoNeural `+10%`，约 40s 合成 |
| 采集 | 2102 帧，约 140ms/帧（首轮页面首次编译时会明显更慢，稳定后 110–150ms） |
| 编码 | libx264 medium，约 40s |
| 单次总耗时 | 约 6 分钟 |
| 成本 | 0（edge-tts 免费、无模型调用） |

## 七、下一步可选项

1. ~~**配乐**：再来一条 BGM 轨，`amix` 压到 −18dB 垫底~~ 已完成，见「二·六」。换曲直接替换 `assets/bgm/tech-news.m4a`，或给 `render-brief.ps1` 加 `-BgmPath`。
2. ~~**投放**：成片目前落在 `renders/`；要自动推飞书/公众号/抖音，需要另加发布环节~~ 飞书已完成（见「二·八」：视频消息 + 云盘归档）；公众号和抖音仍需各自的发布授权，暂不做。
3. ~~**封面**：`still --page /render/cover --size vertical` 出竖版封面~~ 已完成，见「二·七」，并已接进流水线自动出图。
4. **字数/语速自适应**：条目多或稿子长时，按目标时长反算语速（当前固定 `+10%`，70s 片子对抖音偏长，想压到 55s 左右可试 `+20%`）。
