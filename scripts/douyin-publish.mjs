#!/usr/bin/env node
/**
 * 抖音开放平台发布：扫码授权 → 上传视频 → 创建作品。
 *
 * 前置（必须先在开放平台控制台做好，否则接口一律 401/无权限）：
 *   1. 创建「移动/网站应用」，拿到 client_key / client_secret
 *   2. 应用详情 > 能力管理 > 能力实验室 > 申请「代替用户发布内容到抖音」（scope `video.create.bind`）
 *   3. 在「授权回调域」里配置好回调地址（网页授权必须与之一致）
 *
 * 用法：
 *   node scripts/douyin-publish.mjs auth-url
 *   node scripts/douyin-publish.mjs auth --code <授权码>
 *   node scripts/douyin-publish.mjs refresh
 *   node scripts/douyin-publish.mjs whoami
 *   node scripts/douyin-publish.mjs upload --video renders/x.mp4 --text "标题 #话题" [--cover-at 1.5] [--dry-run]
 *   node scripts/douyin-publish.mjs upload --from-pack publish/2026-12-18-douyin
 *
 * 凭据：config/douyin.json（client_key/client_secret/redirect_uri），token 存 config/douyin-token.json（均不入库）
 * 退出码：0 成功；2 参数/配置缺失；4 接口失败
 */
import fs from "node:fs";
import path from "node:path";

const CFG_PATH = path.resolve("config", "douyin.json");
const TOKEN_PATH = path.resolve("config", "douyin-token.json");
const API = "https://open.douyin.com";
const SCOPES = ["user_info", "video.create", "video.data"];

const argv = process.argv.slice(2);
const cmd = argv[0] || "help";
const flag = (name, fallback = undefined) => {
  const i = argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = argv[i + 1];
  return v && !v.startsWith("--") ? v : true;
};
const has = (name) => argv.includes(`--${name}`);

function die(code, message, extra) {
  console.error(message);
  if (extra) console.error(JSON.stringify(extra, null, 2));
  process.exit(code);
}

function loadConfig() {
  const env = {
    client_key: process.env.DOUYIN_CLIENT_KEY,
    client_secret: process.env.DOUYIN_CLIENT_SECRET,
    redirect_uri: process.env.DOUYIN_REDIRECT_URI,
  };
  let file = {};
  if (fs.existsSync(CFG_PATH)) file = JSON.parse(fs.readFileSync(CFG_PATH, "utf8"));
  const cfg = { ...file, ...Object.fromEntries(Object.entries(env).filter(([, v]) => v)) };
  if (!cfg.client_key || !cfg.client_secret) {
    die(2, `缺少 client_key/client_secret。请写 ${CFG_PATH} 或设环境变量 DOUYIN_CLIENT_KEY / DOUYIN_CLIENT_SECRET。`);
  }
  return cfg;
}

function loadToken() {
  if (!fs.existsSync(TOKEN_PATH)) die(2, `还没有授权令牌（${TOKEN_PATH}）。先跑 auth-url → 扫码 → auth --code <授权码>。`);
  return JSON.parse(fs.readFileSync(TOKEN_PATH, "utf8"));
}

function saveToken(t) {
  fs.mkdirSync(path.dirname(TOKEN_PATH), { recursive: true });
  fs.writeFileSync(TOKEN_PATH, `${JSON.stringify(t, null, 2)}\n`, "utf8");
}

async function api(pathname, { method = "GET", query = {}, token, body, form } = {}) {
  const url = new URL(API + pathname);
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  const headers = {};
  if (token) headers["access-token"] = token;
  let payload;
  if (form) {
    payload = form;
  } else if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const res = await fetch(url, { method, headers, body: payload });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text.slice(0, 800) };
  }
  return { status: res.status, json };
}

const now = () => Math.floor(Date.now() / 1000);

async function ensureToken(cfg) {
  const t = loadToken();
  if (t.expires_at && t.expires_at - now() > 300) return t;
  if (!t.refresh_token) die(2, "access_token 已过期且没有 refresh_token，需要重新授权（auth-url → auth --code）。", t);
  const { json } = await api("/oauth/refresh_token/", {
    method: "POST",
    body: { client_key: cfg.client_key, grant_type: "refresh_token", refresh_token: t.refresh_token },
  });
  if (!json?.data?.access_token) die(4, "刷新令牌失败，需要重新授权。", json);
  const next = {
    ...t,
    ...json.data,
    expires_at: now() + Number(json.data.expires_in || 0),
    refresh_expires_at: now() + Number(json.data.refresh_expires_in || 0),
    updated_at: new Date().toISOString(),
  };
  saveToken(next);
  console.error("令牌已自动刷新");
  return next;
}

/** 从发布包目录读标题、简介、成片，避免重复手写 */
function readPack(dir) {
  const video = path.join(dir, "video.mp4");
  if (!fs.existsSync(video)) die(2, `发布包里没有 video.mp4：${dir}`);
  const desc = fs.existsSync(path.join(dir, "desc.txt")) ? fs.readFileSync(path.join(dir, "desc.txt"), "utf8") : "";
  const title = fs.existsSync(path.join(dir, "title.txt")) ? fs.readFileSync(path.join(dir, "title.txt"), "utf8").trim() : "";
  // 抖音 text 字段就是作品描述：标题 + 正文（正文里已带话题）
  return { video, title, desc: desc.trim(), text: [title, desc.trim()].filter(Boolean).join("\n") };
}

async function main() {
  if (cmd === "help" || cmd === "--help" || cmd === "-h") {
    console.log(fs.readFileSync(new URL(import.meta.url), "utf8").split("*/")[0].split("/**")[1]);
    return;
  }

  const cfg = loadConfig();

  if (cmd === "auth-url") {
    const redirect = cfg.redirect_uri || "";
    const url = new URL(`${API}/platform/oauth/connect/`);
    url.searchParams.set("client_key", cfg.client_key);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", SCOPES.join(","));
    url.searchParams.set("redirect_uri", redirect);
    url.searchParams.set("state", "briefvideo");
    console.log(url.toString());
    console.error("扫码授权后，把回调地址里的 code 拿出来：node scripts/douyin-publish.mjs auth --code <code>");
    return;
  }

  if (cmd === "auth") {
    const code = flag("code");
    if (!code || code === true) die(2, "缺少 --code");
    const { json } = await api("/oauth/access_token/", {
      method: "POST",
      body: { client_key: cfg.client_key, client_secret: cfg.client_secret, code, grant_type: "authorization_code" },
    });
    if (!json?.data?.access_token) die(4, "换取令牌失败（code 只能用一次，且 5 分钟内有效）。", json);
    const token = {
      access_token: json.data.access_token,
      refresh_token: json.data.refresh_token,
      open_id: json.data.open_id,
      scope: json.data.scope,
      expires_at: now() + Number(json.data.expires_in || 0),
      refresh_expires_at: now() + Number(json.data.refresh_expires_in || 0),
      saved_at: new Date().toISOString(),
    };
    saveToken(token);
    console.log(JSON.stringify({ ok: true, open_id: token.open_id, scope: token.scope, expiresAt: token.expires_at }, null, 2));
    return;
  }

  if (cmd === "refresh") {
    const t = await ensureToken(cfg);
    console.log(JSON.stringify({ ok: true, open_id: t.open_id, expiresAt: t.expires_at }, null, 2));
    return;
  }

  if (cmd === "whoami") {
    const t = await ensureToken(cfg);
    const { json } = await api("/oauth/userinfo/", { query: { access_token: t.access_token, open_id: t.open_id } });
    console.log(JSON.stringify({ ok: json?.data?.error_code === 0, data: json?.data ?? json }, null, 2));
    return;
  }

  if (cmd === "upload") {
    const packDir = flag("from-pack");
    let video = flag("video");
    let text = flag("text");
    if (packDir && packDir !== true) {
      const pack = readPack(path.resolve(packDir));
      video = pack.video;
      text = text && text !== true ? text : pack.text;
    }
    if (!video || video === true) die(2, "缺少 --video（或 --from-pack <发布包目录>）");
    if (!text || text === true) die(2, "缺少 --text（作品描述，含 #话题）");
    if (!fs.existsSync(video)) die(2, `视频不存在：${video}`);
    const coverAt = Number(flag("cover-at", "1.5"));
    const dryRun = has("dry-run");
    const sizeMB = fs.statSync(video).size / 1048576;

    if (dryRun) {
      console.log(
        JSON.stringify(
          { ok: true, dryRun: true, video, sizeMB: Number(sizeMB.toFixed(2)), text, coverAt, note: "dry-run 不校验授权与权限" },
          null,
          2,
        ),
      );
      return;
    }

    const t = await ensureToken(cfg);
    console.error(`上传 ${path.basename(video)}（${sizeMB.toFixed(2)} MB），open_id ${t.open_id}`);

    // 1. 上传视频 → video_id
    const fd = new FormData();
    fd.append("video", new Blob([fs.readFileSync(video)], { type: "video/mp4" }), path.basename(video));
    const up = await api("/api/douyin/v1/video/upload_video/", {
      method: "POST",
      query: { open_id: t.open_id },
      token: t.access_token,
      form: fd,
    });
    const videoId = up.json?.data?.video?.video_id ?? up.json?.data?.video_id;
    if (!videoId) die(4, "上传视频失败（多半是没申请「代替用户发布内容到抖音」权限，或视频超 50MB 需分片）。", up.json);
    console.error(`已上传，video_id ${String(videoId).slice(0, 24)}…`);

    // 2. 创建作品
    const created = await api("/api/douyin/v1/video/create_video/", {
      method: "POST",
      query: { open_id: t.open_id },
      token: t.access_token,
      body: { video_id: videoId, text, cover_tsp: Number.isFinite(coverAt) ? coverAt : 1.5 },
    });
    const itemId = created.json?.data?.item_id;
    if (!itemId) die(4, "创建作品失败。", created.json);
    console.log(JSON.stringify({ ok: true, itemId, videoId, text, video: path.basename(video) }, null, 2));
    return;
  }

  die(2, `未知命令 ${cmd}，用 --help 看用法`);
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(4);
});
