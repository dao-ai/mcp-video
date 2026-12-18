// 给「机枢日报」视频配旁白：edge-tts 合成 → 按真实音频时长排镜头 → 拼整轨旁白
// 用法：node scripts/narrate.mjs [--date 2026-12-18] [--voice zh-CN-XiaoxiaoNeural] [--rate +10%] [--pad 0.6]
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { MsEdgeTTS, OUTPUT_FORMAT } from "msedge-tts";

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const today = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
}).format(new Date());
const date = arg("date", today);
const voice = arg("voice", process.env.BRIEF_VOICE || "zh-CN-XiaoxiaoNeural");
const rate = arg("rate", process.env.BRIEF_VOICE_RATE || "+10%");
const pad = Number(arg("pad", "0.6"));

const dataDir = path.resolve("data");
const jsonPath = path.join(dataDir, `brief-${date}.json`);
const audioDir = path.join(dataDir, `narration-${date}`);
const trackPath = path.join(dataDir, `narration-${date}.m4a`);

const run = (cmd, argv) =>
  new Promise((resolve, reject) => {
    const child = spawn(cmd, argv, { windowsHide: true });
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => (out += c.toString()));
    child.stderr.on("data", (c) => (err += c.toString()));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve({ out, err }) : reject(new Error(`${cmd} exit ${code}: ${err.slice(-800)}`))));
  });

const probe = async (file) => {
  const { out } = await run("ffprobe", [
    "-v", "error",
    "-show_entries", "format=duration",
    "-of", "default=noprint_wrappers=1:nokey=1",
    file,
  ]);
  const value = Number(out.trim());
  if (!Number.isFinite(value) || value <= 0) throw new Error(`ffprobe 读不到时长：${file}`);
  return value;
};

// 念稿用：去掉省略号，避免 TTS 读成「点点点」
const speech = (text) =>
  String(text ?? "")
    .replace(/…+/g, "。")
    .replace(/\s+/g, " ")
    .trim();

const brief = JSON.parse(await fs.readFile(jsonPath, "utf8"));
const sections = brief.sections ?? [];
if (sections.length === 0) {
  console.error("❌ brief json 里没有 sections，先跑 brief-json.mjs");
  process.exit(2);
}

const blocks = [];
blocks.push({
  kind: "intro",
  text: speech([brief.title, brief.lead].filter(Boolean).join("。")),
});
for (const s of sections) {
  blocks.push({
    kind: "section",
    n: s.n,
    heading: s.heading,
    point: s.point,
    detail: s.detail ?? "",
    text: speech(`${s.heading}。${s.point}`),
  });
}
if (brief.closing) {
  blocks.push({ kind: "closing", text: speech(brief.closing) });
}

await fs.rm(audioDir, { recursive: true, force: true });
await fs.mkdir(audioDir, { recursive: true });

const tts = new MsEdgeTTS();
await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);

const audioFiles = [];
try {
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];
    const dir = path.join(audioDir, `b${i}`);
    await fs.mkdir(dir, { recursive: true });
    const { audioFilePath } = await tts.toFile(dir, block.text, { rate });
    const dur = await probe(audioFilePath);
    const extra = block.kind === "section" ? pad : pad + 0.3;
    block.audioPath = audioFilePath;
    block.audioSec = Number(dur.toFixed(3));
    block.durationSec = Number(Math.max(2.8, dur + extra).toFixed(2));
    audioFiles.push(audioFilePath);
    console.error(`  ${block.kind}${block.n ?? ""} 语音 ${block.audioSec}s → 镜头 ${block.durationSec}s`);
  }
} finally {
  tts.close();
}

let cursor = 0;
for (const block of blocks) {
  block.startSec = Number(cursor.toFixed(2));
  cursor += block.durationSec;
}
const total = Number(cursor.toFixed(2));

// 拼整轨旁白：每段补静音到镜头时长，保证音画对齐
const inputs = audioFiles.flatMap((f) => ["-i", f]);
const chains = audioFiles.map(
  (_, i) => `[${i}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,apad=whole_dur=${blocks[i].durationSec}[a${i}]`,
);
const concatInputs = audioFiles.map((_, i) => `[a${i}]`).join("");
const filter = `${chains.join(";")};${concatInputs}concat=n=${audioFiles.length}:v=0:a=1[out]`;

await run("ffmpeg", [
  "-y", "-hide_banner", "-loglevel", "error",
  ...inputs,
  "-filter_complex", filter,
  "-map", "[out]",
  "-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "2",
  trackPath,
]);
const trackSec = await probe(trackPath);

const payload = {
  ...brief,
  blocks,
  durationSec: total,
  narration: { path: trackPath, voice, rate, durationSec: Number(trackSec.toFixed(3)) },
  generatedAt: new Date().toISOString(),
};

const json = `${JSON.stringify(payload, null, 2)}\n`;
await fs.writeFile(jsonPath, json, "utf8");
await fs.writeFile(path.join(dataDir, "brief-latest.json"), json, "utf8");

console.log(
  JSON.stringify(
    {
      ok: true,
      date,
      blocks: blocks.length,
      durationSec: total,
      narrationSec: Number(trackSec.toFixed(3)),
      narration: trackPath,
      voice,
      rate,
    },
    null,
    2,
  ),
);
