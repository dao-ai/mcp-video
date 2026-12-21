# v0.13.0 发版说明

记录时间：2026-12-21

一句话总结：**把 Copilot 遗留的一批未提交改动，走完「审查 → 修复 → PR → CI → 合并 → 发版」全流程，已上线 npm。**

---

## 一、背景

GitHub Copilot 在 git worktree（不是主目录）里改了 2000+ 行代码，但**一个 commit 都没建**。主工作区看起来「没同步」是正常的——两套工作区，改动压根没往那边走。这也实证了一件事：**Copilot 改代码不会自动提交**，改动只留在工作区，需要人工介入。

## 二、结果速览

| 项目 | 结果 |
|---|---|
| 版本 | `0.13.0`（minor，因新增 MCP 工具/参数） |
| npm | `@dao-ai/mcp-video@0.13.0`，带 SLSA provenance 签名 |
| 合并 | PR #1、#2 均已 squash 合并进 main |
| 代码审查 | 发现 8 个问题，全部处理（7 修 + 1 架构重构） |
| 验证 | build / lint / test **116/116** / e2e:ci 全通过；CI 三 job 全绿 |
| 分支 | 两个已合并的远程分支已清理，远程只剩 main |

## 三、做了什么

### 功能（来自原改动）

幂等渲染、Streamable HTTP 模态、MCP Tasks 磁盘持久化、素材导入/生成/发布工具、Docker 化、结构化视频模板等，共 33 个文件（+4003/−36）。

### 审查修复（本次工作的重点）

| 级别 | 问题 | 修法 |
|---|---|---|
| 🔴 高危 | 素材下载 SSRF：只校验初始 URL，302 可跳转到 `127.0.0.1`/云元数据地址 | 新增 `fetchValidated()`，`redirect:manual` 逐跳校验私网，最多 5 跳 |
| 🔴 高危 | DiskTaskStore 路径穿越：`taskId` 直接拼路径，`../../foo` 可越界读写 | 加 `^[A-Za-z0-9_-]+$` 校验，非法 ID 拒绝 |
| 🟡 中危 | 幂等落盘 fire-and-forget，失败静默吞错 | 改 `await` + 失败日志 |
| 🟡 中危 | 幂等键只在启动时清理，长期运行堆积 | HTTP 服务加 6 小时定时 prune |
| 🟡 中危 | Range 请求 `end` 超文件尾直接 416 | clamp 到 `size-1`，修复播放器拖尾失败 |
| 🟡 中危 | 估算公式方向反了（高分辩率被低估、小图被夸大） | 改按像素正比 + 1.5 安全系数，非法尺寸兜底 |
| 🟢 低危 | `preview.ts` 三元两分支相同 | 删除冗余 |
| ⚙️ 架构 | `render_video_task` spawn 子进程自调用，依赖 cwd 有 `dist/`、取消不可靠 | 改进程内调用，AbortSignal 真正终止渲染；补 `idempotencyKey` 入参 |

## 四、关键节点

1. **定位**：主目录干净，实际改动在 Copilot worktree，全部未提交。
2. **审查**：读核心模块 + 跑 tsc/test，发现 8 个问题（SSRF 和路径穿越为高危）。
3. **修复**：分三批修复并补回归测试，测试数 104 → 116。
4. **PR #1**：rebase 到最新 main → push → 开 PR → CI 挂 2 个（lint `require-await`、`ci-smoke` 预算断言卡边界）→ 修复重跑全绿 → squash 合并（`14986dd`）。
5. **PR #2**：单独处理架构问题，进程内调用重构 → CI 三 job 全绿 → squash 合并（`5ed1a43`）。
6. **发版**：整理 CHANGELOG → bump `0.13.0` → 打 tag → GitHub Actions 自动发布（带 provenance）→ npm 上线 → 清理远程分支。

release commit：`eb7b9a3`，tag：`v0.13.0`。

## 五、经验沉淀

- **Copilot 不自动提交**：改动只在 worktree 工作区，找改动要查 `git worktree list`，别只看主目录。
- **本地验证必须跑 lint**：CI 会跑，只跑 tsc + test 会漏掉 `@typescript-eslint/require-await` 这类错误。
- **改估算公式要同步查 e2e**：依赖具体估算值的断言会卡在边界上。
- **squash 后判断「是否已合并」要看 PR 状态**：commit hash 被改写，`git merge-base` 会误报未合并。
- **发布只能走 GitHub Actions**：本地 `npm publish` 拿不到 OIDC，无法生成 provenance。

## 六、相关链接

- npm：https://www.npmjs.com/package/@dao-ai/mcp-video/v/0.13.0
- PR #1：https://github.com/dao-ai/mcp-video/pull/1
- PR #2：https://github.com/dao-ai/mcp-video/pull/2
- 完整变更记录：`CHANGELOG.md` 的 `[0.13.0]` 段
