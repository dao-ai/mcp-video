import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { escapeHtml } from "./preview.js";
import { sceneProxyOrigin, sceneProxyPath } from "./scene-proxy.js";

/** 导出前的场景预览会话：只挂源页面供浏览器查看，不采集帧、不编码。 */
export interface ScenePreview {
  id: string;
  /** 原始目标地址（内联/本地文件为 file://，外部站点为 http(s)://） */
  targetUrl: string;
  /** 内联 / 本地文件经同源 /page 路由下发（iframe 才能访问 contentWindow.__seek） */
  servedInline: boolean;
  width: number;
  height: number;
  durationSec: number;
  fps: number;
  startOffsetSec: number;
  createdAt: number;
  /** 内联落地临时文件的清理函数 */
  cleanup?: () => Promise<void>;
}

/** 预览会话 TTL：过期后自动清理并删除落地的临时 HTML 文件 */
export const SCENE_PREVIEW_TTL_MS = 30 * 60 * 1000;

const scenes = new Map<string, ScenePreview>();

export interface RegisterScenePreviewInput {
  targetUrl: string;
  servedInline: boolean;
  width: number;
  height: number;
  durationSec: number;
  fps: number;
  startOffsetSec: number;
  cleanup?: () => Promise<void>;
}

export function registerScenePreview(
  input: RegisterScenePreviewInput,
): ScenePreview {
  const id = randomUUID();
  const scene: ScenePreview = {
    id,
    targetUrl: input.targetUrl,
    servedInline: input.servedInline,
    width: input.width,
    height: input.height,
    durationSec: input.durationSec,
    fps: input.fps,
    startOffsetSec: input.startOffsetSec,
    createdAt: Date.now(),
    cleanup: input.cleanup,
  };
  scenes.set(id, scene);
  return scene;
}

export function getScenePreview(id: string): ScenePreview | undefined {
  return scenes.get(id);
}

/** iframe 实际加载地址：内联/本地文件走同源 /page 下发；外部站点经场景子域名
 *  同源代理（路径与原站一致，等价于 `/`），代理不可用时才退回原地址。 */
export function sceneFrameSrc(scene: ScenePreview): string {
  if (scene.servedInline) return `/scene/${scene.id}/page`;
  const proxied = sceneProxyOrigin(scene.targetUrl);
  return proxied ? sceneProxyPath(scene.targetUrl) : scene.targetUrl;
}

/** 内联 / 本地文件落地的磁盘路径（供 /page 路由回读）。 */
export function sceneInlineFilePath(scene: ScenePreview): string | undefined {
  if (!scene.servedInline) return undefined;
  try {
    return fileURLToPath(scene.targetUrl);
  } catch {
    return undefined;
  }
}

export async function pruneScenePreviews(now: number = Date.now()): Promise<void> {
  const cleanups: Array<Promise<void>> = [];
  for (const [id, scene] of scenes) {
    if (now - scene.createdAt >= SCENE_PREVIEW_TTL_MS) {
      scenes.delete(id);
      if (scene.cleanup) cleanups.push(scene.cleanup().catch(() => undefined));
    }
  }
  await Promise.all(cleanups);
}

export function renderScenePreviewPage(scene: ScenePreview): string {
  const frameSrc = escapeHtml(sceneFrameSrc(scene));
  const maxMs = Math.round(scene.durationSec * 1000);
  const stepMs = Math.max(1, Math.round(1000 / scene.fps));
  const startMs = Math.min(
    Math.round((scene.startOffsetSec ?? 0) * 1000),
    maxMs,
  );
  const width = scene.width;
  const height = scene.height;

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>mcp-video 场景预览 · ${escapeHtml(scene.id)}</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#090b10;color:#eef2ff;font:14px system-ui,"Segoe UI","Microsoft YaHei",sans-serif}
.wrap{height:100vh;display:flex;gap:16px;padding:16px;overflow:hidden}
.stage{position:relative;flex:1 1 auto;min-width:0;display:flex;align-items:center;justify-content:center;border:1px solid #1f2738;border-radius:14px;background:#0d1117;overflow:hidden}
#frame{position:absolute;left:50%;top:50%;border:0;border-radius:12px;background:#111827;transform-origin:center center;box-shadow:0 10px 40px rgba(0,0,0,.5)}
.side{flex:0 0 300px;display:flex;flex-direction:column;gap:14px;overflow-y:auto}
.meta{display:flex;flex-wrap:wrap;gap:8px;color:#9ca3af;font:12px monospace}
.meta b{color:#eef2ff}
.badge{border:1px solid #293248;border-radius:8px;padding:4px 10px}
.panel{border:1px solid #293248;border-radius:12px;padding:12px;background:#111827}
.controls{display:flex;flex-direction:column;gap:10px}
.controls .row{display:flex;align-items:center;justify-content:space-between;gap:10px}
.btn-group{display:flex;align-items:center;gap:6px}
.icon-btn{width:34px;height:34px;display:flex;align-items:center;justify-content:center;border:1px solid #293248;background:#1f2738;color:#eef2ff;border-radius:8px;cursor:pointer;padding:0}
.icon-btn:hover{border-color:#6366f1}
.icon-btn svg{width:18px;height:18px;fill:currentColor}
input[type=range]{flex:1;accent-color:#6366f1}
#clock{color:#9ca3af;font:12px monospace;white-space:nowrap}
#status{color:#9ca3af;font-size:12px;min-height:16px;line-height:1.5}
.tip{color:#9ca3af;font-size:12px;line-height:1.6}
code{color:#c7d2fe}
@media (max-width: 860px){
  .wrap{flex-direction:column;overflow:auto}
  .side{flex:1 1 auto;width:100%}
  .stage{min-height:50vh}
}
</style>
</head>
<body>
<div class="wrap">
  <div class="stage" id="stage">
    <iframe id="frame" src="${frameSrc}" allow="autoplay" playsinline></iframe>
  </div>
  <aside class="side">
    <div class="meta">
      <span class="badge">预览 <b>${escapeHtml(scene.id)}</b></span>
      <span class="badge">画幅 <b>${width}×${height}</b></span>
      <span class="badge">时长 <b>${scene.durationSec}s</b></span>
      <span class="badge">帧率 <b>${scene.fps}fps</b></span>
    </div>
    <div class="panel controls">
      <div class="row">
        <div class="btn-group">
          <button id="restart" class="icon-btn" type="button" title="回到开头" aria-label="回到开头"><svg viewBox="0 0 24 24"><path d="M6 6h2v12H6zM18.5 12L8 6v12z"/></svg></button>
          <button id="play" class="icon-btn" type="button" title="播放/暂停" aria-label="播放/暂停"><svg id="playIcon" viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg></button>
          <button id="prevFrame" class="icon-btn" type="button" title="上一帧" aria-label="上一帧"><svg viewBox="0 0 24 24"><path d="M8 12L15.5 5.5v13z"/></svg></button>
          <button id="nextFrame" class="icon-btn" type="button" title="下一帧" aria-label="下一帧"><svg viewBox="0 0 24 24"><path d="M16 12L8.5 5.5v13z"/></svg></button>
        </div>
        <span id="clock">${(startMs / 1000).toFixed(2)}s / ${(maxMs / 1000).toFixed(2)}s</span>
      </div>
      <input id="timeline" type="range" min="0" max="${maxMs}" step="${stepMs}" value="${startMs}" aria-label="时间轴">
    </div>
    <div class="panel" id="status"></div>
    <div class="tip">这是导出前的源页面预览，<b>不采集帧、不编码</b>。页面若暴露 <code>window.__seek(tMs)</code>，拖动时间轴可逐帧定位；未暴露时页面按自身动画自动播放。外部 http(s) 站点默认走场景子域名同源代理（<code>&lt;id&gt;.scene.localhost</code>），页面路径与原站一致，因此也能逐帧定位；只有关掉代理或页面本身没暴露 <code>__seek</code> 时，时间轴才只改时钟。确认满意后再调 <code>render_video</code> / <code>render_storyboard</code> 正式出片。</div>
  </aside>
</div>
<script>
const W = ${width}, H = ${height}, MAX_MS = ${maxMs}, STEP_MS = ${stepMs}, FPS = ${scene.fps};
const frame = document.getElementById("frame");
// 同源子页面继承父页链接里的 ?token=，否则 iframe 子请求会被 401 挡住；
// 外部 http(s) 站点走场景子域名代理（同源、按场景 UUID 放行），不拼本地令牌
const frameSrc = frame.getAttribute("src") || "";
if (frameSrc.startsWith("/scene/")) {
  frame.src = frameSrc + (frameSrc.includes("?") ? "&" : "?") + location.search.slice(1);
}
const stage = document.getElementById("stage");
const timeline = document.getElementById("timeline");
const clock = document.getElementById("clock");
const status = document.getElementById("status");

function fmt(ms) { return (ms / 1000).toFixed(2) + "s"; }

function layout() {
  const availW = Math.max(160, stage.clientWidth - 24);
  const availH = Math.max(160, stage.clientHeight - 24);
  const s = Math.min(availW / W, availH / H, 1);
  frame.style.width = W + "px";
  frame.style.height = H + "px";
  frame.style.transform = "translate(-50%,-50%) scale(" + s + ")";
}
window.addEventListener("resize", layout);

function trySeek(ms) {
  const win = frame.contentWindow;
  if (!win) return "missing";
  let fn;
  try {
    fn = win.__seek;
  } catch {
    // 读取 contentWindow 的属性抛 SecurityError：源页面与预览壳不同源，
    // 浏览器不让读 iframe 内部，这时既不能 seek 也无法判断页面到底有没有 __seek
    return "cross-origin";
  }
  if (typeof fn === "function") {
    try { fn.call(win, ms); return "seekable"; } catch { return "seek-error"; }
  }
  return "missing";
}

const playIcon = document.getElementById("playIcon");
const ICON_PLAY = "M8 5v14l11-7z";
const ICON_PAUSE = "M6 5h4v14H6zM14 5h4v14h-4z";
let playing = false;

const frameOrigin = (() => {
  try { return frameSrc ? new URL(frameSrc, location.href).origin : ""; } catch { return ""; }
})();
const STATUS_TEXT = {
  probing: "",
  seekable: "",
  missing: "⚠️ 该页面未暴露 window.__seek(tMs)，时间轴只改时钟、画面按页面自身动画播放",
  "cross-origin": "⚠️ 源页面与预览壳跨源（" + frameOrigin + "），浏览器不允许读取 iframe 内部，时间轴只改时钟。" +
    "要逐帧定位请改用内联 HTML、<code>file:///</code> 本地文件，或让页面走同源代理（http(s) 场景默认开启）",
  "seek-error": "⚠️ 页面暴露了 window.__seek，但调用时报错；时间轴只改时钟，请检查页面 __seek 实现",
};
let lastStatus = null;

function renderStatus(state) {
  if (state === lastStatus) return;
  lastStatus = state;
  status.textContent = STATUS_TEXT[state] ?? "";
  status.dataset.state = state;
}

function seekTo(ms) {
  const clamped = Math.min(MAX_MS, Math.max(0, Math.round(ms)));
  timeline.value = String(clamped);
  clock.textContent = fmt(clamped) + " / " + fmt(MAX_MS);
  renderStatus(trySeek(clamped));
}

// 页面 load 完到 __seek 挂上还有一段空窗（客户端组件要等 hydration + useEffect），
// 这段空窗里判定「未暴露」会误报，所以先标 probing，短轮询到出现或超时再定状态。
let probeTimer = null;
let probeDeadline = 0;

function stopProbe() {
  if (probeTimer !== null) {
    clearInterval(probeTimer);
    probeTimer = null;
  }
}

function probeSeek() {
  const state = trySeek(Number(timeline.value));
  if (state !== "missing") {
    stopProbe();
    renderStatus(state);
    return;
  }
  if (Date.now() >= probeDeadline) {
    stopProbe();
    renderStatus(state);
  }
}

function startProbe() {
  stopProbe();
  probeDeadline = Date.now() + 4000;
  renderStatus("probing");
  probeTimer = setInterval(probeSeek, 200);
}

timeline.addEventListener("input", () => seekTo(Number(timeline.value)));

function setPlaying(next) {
  playing = next;
  playIcon.querySelector("path").setAttribute("d", playing ? ICON_PAUSE : ICON_PLAY);
  try {
    const win = frame.contentWindow;
    if (win && win.document) {
      const video = win.document.querySelector("video");
      if (video) { next ? video.play() : video.pause(); }
    }
  } catch { /* 跨域页面忽略 */ }
}

document.getElementById("play").addEventListener("click", () => setPlaying(!playing));
document.getElementById("restart").addEventListener("click", () => { setPlaying(false); seekTo(0); });
document.getElementById("prevFrame").addEventListener("click", () => seekTo(Number(timeline.value) - STEP_MS));
document.getElementById("nextFrame").addEventListener("click", () => seekTo(Number(timeline.value) + STEP_MS));

frame.addEventListener("load", () => {
  layout();
  startProbe();
});
layout();
</script>
</body>
</html>`;
}
