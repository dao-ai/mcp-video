#!/usr/bin/env node
/**
 * 推送晨报成片：发一条飞书视频消息，并把成片 + 封面归档到飞书云盘。
 *
 * 用法：
 *   node scripts/push-brief.mjs --video renders/x.mp4 --cover renders/x-cover.png
 *   node scripts/push-brief.mjs --video ... --cover ... --to ou_xxx     # 发到某人/某群
 *   node scripts/push-brief.mjs --video ... --cover ... --no-message    # 只归档不发消息
 *   node scripts/push-brief.mjs --video ... --cover ... --no-archive    # 只发消息
 *
 * 环境变量：BRIEF_PUSH_TO（默认发给本人大鼻子）、LARK_CLI（lark-cli 路径）
 * 退出码：0 成功；4 推送失败（不传会阻断成片）
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const SELF_OPEN_ID = "ou_490ab92fa6b44944790712e859761345";

const argv = process.argv.slice(2);
const flag = (name, fallback = undefined) => {
  const i = argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = argv[i + 1];
  return v && !v.startsWith("--") ? v : true;
};

const video = flag("video");
const cover = flag("cover");
const to = flag("to") || process.env.BRIEF_PUSH_TO || SELF_OPEN_ID;
const date = flag("date") || new Date().toISOString().slice(0, 10);
const noMessage = Boolean(flag("no-message", false));
const noArchive = Boolean(flag("no-archive", false));

if (!video || video === true) {
  console.error("缺少 --video");
  process.exit(2);
}
if (!fs.existsSync(video)) {
  console.error(`成片不存在：${video}`);
  process.exit(2);
}

function findLarkCli() {
  if (process.env.LARK_CLI) return process.env.LARK_CLI;
  const probe = spawnSync("lark-cli", ["--version"], { encoding: "utf8" });
  if (probe.status === 0) return "lark-cli";
  const guess = path.join(process.env.APPDATA || "", "npm", "lark-cli.cmd");
  return fs.existsSync(guess) ? guess : null;
}

const cli = findLarkCli();
if (!cli) {
  console.error("找不到 lark-cli，跳过推送");
  process.exit(4);
}

/** lark-cli 会往 stdout 打进度行，再从里面摘 JSON */
function run(args, cwd) {
  const r = spawnSync(cli, args, { cwd, encoding: "utf8", shell: process.platform === "win32" });
  const out = `${r.stdout ?? ""}`;
  const start = out.indexOf("{");
  const end = out.lastIndexOf("}");
  let json = null;
  if (start !== -1 && end > start) {
    try {
      json = JSON.parse(out.slice(start, end + 1));
    } catch {
      json = null;
    }
  }
  return { status: r.status, json, stderr: `${r.stderr ?? ""}`.trim(), stdout: out.trim() };
}

const result = { ok: false, date, video, cover: cover || null, message: null, archive: {} };

// 1. 消息：视频 + 封面（服务端偶发 500 / token 失效，重试 2 次）
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const RETRY_HINTS = /retryable|HTTP 50\d|temporary token|timeout|network/i;

if (!noMessage) {
  const dir = path.dirname(path.resolve(video));
  const args = ["im", "+messages-send"];
  args.push(to.startsWith("oc_") ? "--chat-id" : "--user-id", String(to));
  args.push("--video", path.basename(video));
  if (cover && cover !== true && fs.existsSync(cover)) {
    args.push("--video-cover", path.basename(cover));
  }
  args.push("--idempotency-key", `brief-${date}`);

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const r = run(args, dir);
    if (r.json?.ok) {
      result.message = { chatId: r.json.data?.chat_id ?? null, messageId: r.json.data?.message_id ?? null, attempts: attempt };
      break;
    }
    const why = r.json?.error?.message || r.stderr || `exit ${r.status}`;
    result.message = { error: why, attempts: attempt };
    if (attempt === 3 || !RETRY_HINTS.test(why)) break;
    console.error(`第 ${attempt} 次发送失败，${attempt * 5}s 后重试：${why.split("\n")[0]}`);
    sleep(attempt * 5000);
  }
}

// 2. 归档：上传到飞书云盘根目录，拿到长期链接
if (!noArchive) {
  for (const [key, file] of [
    ["video", video],
    ["cover", cover],
  ]) {
    if (!file || file === true) continue;
    const r = run(["drive", "+upload", "--file", path.basename(file)], path.dirname(path.resolve(file)));
    if (r.json?.ok) {
      result.archive[key] = { url: r.json.data?.url ?? null, token: r.json.data?.file_token ?? null };
    } else {
      result.archive[key] = { error: r.json?.error?.message || r.stderr || `exit ${r.status}` };
    }
  }
}

const okMessage = noMessage || Boolean(result.message && !result.message.error);
const okArchive = noArchive || Object.values(result.archive).some((v) => v && v.url);
result.ok = okMessage && okArchive;

console.log(JSON.stringify(result, null, 2));
process.exit(result.ok ? 0 : 4);
