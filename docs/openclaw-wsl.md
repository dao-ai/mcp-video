# 在 WSL 的 OpenClaw 里安装 / 更新 mcp-video

适用：OpenClaw 跑在 WSL（Ubuntu 24.04，systemd user 单元），要接 GitHub 上 `dao-ai/mcp-video`（私有仓库）当出片工具。

与 Windows 那套（[第七节](mcp-usage.md#七openclaw-接入)）的区别只有一个：Linux 没有 Windows Chrome，必须显式指 `CHROME_PATH=/usr/bin/chromium`；其余字段同构。

## 一、前置检查

```bash
node -v            # >= 20，实测 v22.23.1
npm -v
ffmpeg -version | head -1        # 实测 /usr/bin/ffmpeg
chromium --version               # 实测 149.x；没有就 sudo apt install chromium-browser
fc-list :lang=zh | wc -l         # 中文字体数量，>0 才不会出豆腐块
gh auth status                   # 私有仓库要用，需已登录且有 repo 读权限
```

一次性补齐字体（缺字会让中文页渲染成方块，但不会报错，很难查）：

```bash
sudo apt install -y fonts-noto-cjk
```

## 二、安装（从 GitHub 拉）

**不要装到 `/mnt/e`**。逐帧截图是密集小文件 IO，跑到 9p 挂载点上会慢好几倍。放 WSL 的 ext4 家目录：

```bash
gh repo clone dao-ai/mcp-video ~/mcp-video
cd ~/mcp-video
npm ci                 # 实测 15s
npm run build          # 产出 dist/index.js，MCP 入口
npm --prefix site install   # 画布依赖，实测约 2 分钟
npm --prefix site run build # 生产构建，比 next dev 稳且快
```

冒烟验证（不依赖 Next.js，只用 chromium + ffmpeg）：

```bash
CHROME_PATH=/usr/bin/chromium node test/ci-smoke.mjs
# ✅ 链路通过：1.00s / 0.01 MB / 12 帧
```

WSL 比 Windows 快：同样的 12 帧，WSL 采集 3.8s，Windows 9.8s。

## 三、让画布常驻 3000

`render_video` 要访问 Next.js 画布，它必须一直活着。用 systemd user 单元：

`~/.config/systemd/user/mcp-video-site.service`

```ini
[Unit]
Description=mcp-video Next.js canvas (port 3000)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/home/wohugb/mcp-video/site
Environment=NODE_ENV=production
ExecStart=/usr/bin/node /home/wohugb/mcp-video/site/node_modules/next/dist/bin/next start -p 3000
Restart=always
RestartSec=3
StandardOutput=append:/home/wohugb/.openclaw/logs/mcp-video-site.log
StandardError=append:/home/wohugb/.openclaw/logs/mcp-video-site.log

[Install]
WantedBy=default.target
```

```bash
systemctl --user daemon-reload
systemctl --user enable --now mcp-video-site
systemctl --user is-active mcp-video-site          # active
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:3000/render/demo   # 200
loginctl show-user $USER -p Linger                 # 必须是 Linger=yes
```

`Linger=no` 时 WSL 一关终端、或没登录，单元就退。没开的话执行 `sudo loginctl enable-linger $USER`。

## 四、注册到 OpenClaw

### 先解决命令入口问题（最容易踩的坑）

WSL 里 `which openclaw` 很可能指向 `/mnt/d/npm-global/openclaw` —— 那是 **Windows 版 CLI**，在 WSL 里执行它会去读 `D:\OpenClaw\.openclaw\openclaw.json`，看起来"命令成功了"，其实配置写进 Windows 那份，WSL 的 Gateway 一无所知。

真正的 WSL 版入口是 git 安装的 launcher：

```bash
~/.nvm/versions/node/v24.22.3/bin/node ~/.openclaw/git-install/openclaw-launcher.mjs mcp list
```

在 `~/.local/bin/oc` 做一个包装（`~/.local/bin` 已在 Gateway 的 PATH 里），以后统一用 `oc`：

```bash
#!/usr/bin/env bash
set -euo pipefail
NODE_BIN=$(ls -d "$HOME"/.nvm/versions/node/v24*/bin/node 2>/dev/null | sort -V | tail -1)
[ -n "${NODE_BIN:-}" ] || NODE_BIN=/usr/bin/node
exec "$NODE_BIN" "$HOME/.openclaw/git-install/openclaw-launcher.mjs" "$@"
```

```bash
chmod +x ~/.local/bin/oc
oc mcp list        # 应列出 codegraph / swarmvault
```

### 写配置（必须先停 Gateway）

写操作（`add` / `set` / `configure` / `tools` / `unset`）要求 Gateway 停着；运行期间改配置只能走 Control UI。

```bash
systemctl --user stop openclaw-gateway

oc mcp add nextjs-video \
  --command /usr/bin/node \
  --arg /home/wohugb/mcp-video/dist/index.js \
  --env VIDEO_MCP_BASE_URL=http://localhost:3000 \
  --env VIDEO_MCP_OUTPUT_DIR=/home/wohugb/mcp-video/renders \
  --env CHROME_PATH=/usr/bin/chromium \
  --cwd /home/wohugb/mcp-video \
  --timeout 180

oc mcp doctor nextjs-video --probe      # 期望 nextjs-video: ok

systemctl --user start openclaw-gateway
```

`--probe` 会真起一次客户端会话，这就是验证；`mcp list` 只证明定义存在。

### 停 Gateway 后 CLI 可能被锁（正常现象）

停止/启动 Gateway 会触发 sqlite 离线维护，此时任何 CLI 都报：

```
Reason: OpenClaw state at ....sqlite is undergoing offline maintenance ...
```

不是配置坏了，等 20–60 秒重试即可。

## 五、日常更新

分三件事，别混：

```bash
cd ~/mcp-video

# 1) 拉代码
git pull --ff-only

# 2) 依赖变了才装（package-lock.json 有变动就别跳过）
npm ci

# 3) 必须重建：Gateway spawn 的是 dist/index.js，不是 src
npm run build
```

**只有画布（`site/`）有改动时**才需要：

```bash
npm --prefix site install && npm --prefix site run build
systemctl --user restart mcp-video-site
```

**MCP 服务端的 dist 更新后**，Gateway 里跑的还是旧进程（连接级热重载只管配置，不管已经 spawn 的子进程），要重载：

```bash
oc mcp reload              # 或 systemctl --user restart openclaw-gateway
```

最后照例验一遍，不要只看构建有没有报错：

```bash
CHROME_PATH=/usr/bin/chromium node test/ci-smoke.mjs
oc mcp doctor nextjs-video --probe
```

### 一条命令的更新（可挂进 cron / 定时任务）

```bash
cd ~/mcp-video && git pull --ff-only && npm ci && npm run build \
  && CHROME_PATH=/usr/bin/chromium node test/ci-smoke.mjs \
  && oc mcp reload
```

冒烟失败就停在 `&&` 后面，不会把坏版本推给 Gateway。

## 六、排错

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `openclaw mcp list` 里看不到 nextjs-video，但命令提示 Saved | 用的是 Windows 版 CLI，写到了 D 盘配置 | 改用 `oc`，确认 `which -a openclaw` |
| `连不上 http://localhost:3000` | 画布单元没起 | `systemctl --user status mcp-video-site`，看 `~/.openclaw/logs/mcp-video-site.log` |
| 中文变方块/豆腐块 | 缺 CJK 字体 | `sudo apt install fonts-noto-cjk` |
| Chromium 启动失败 | 沙箱或缺少依赖 | 确认 `CHROME_PATH=/usr/bin/chromium`；必要时 `sudo apt install -y libnss3 libatk-bridge2.0-0 libgbm1` |
| CLI 报 offline maintenance | Gateway 停机触发 sqlite 维护 | 等 20–60 秒重试，不要删 state 文件 |
| 渲染超时 | 默认 60s 不够 | 配置里已有 `requestTimeoutMs: 180000`；长片仍建议 `render_storyboard` + `get_render` |
| `git pull` 冲突 | ext4 副本里改过文件 | 改动提交或 `git stash`，别在部署副本里直接改代码 |
