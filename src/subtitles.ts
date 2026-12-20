/**
 * 字幕：把 SRT / WebVTT 文本转成 ASS 再交给 ffmpeg 烧进画面。
 *
 * 为什么不直接用 `subtitles=x.srt`：
 *  1. SRT 没有样式，竖版片上字号/边距全靠 libass 猜，实际出来不是太小就是贴边；
 *  2. Windows 路径里的盘符冒号在 filtergraph 里要转义，空格、中文更麻烦。
 * 所以这里统一生成带 PlayRes 的 ASS（字号边距按视频高度算），
 * 落盘用一个纯 ASCII 文件名，ffmpeg 以该目录为 cwd 调用，绕开全部转义问题。
 */
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

export interface SubtitleCue {
  startSec: number;
  endSec: number;
  text: string;
}

const TIMESTAMP = /^(?:(\d+):)?(\d{1,2}):(\d{1,2})[,.](\d{1,3})$/;

function parseTimestamp(input: string): number | undefined {
  const m = TIMESTAMP.exec(input.trim());
  if (!m) return undefined;
  const [, h, mi, s, ms] = m;
  return (
    Number(h ?? 0) * 3600 +
    Number(mi) * 60 +
    Number(s) +
    Number(ms.padEnd(3, "0")) / 1000
  );
}

/** 解析 SRT / WebVTT：两者时间轴格式一致（SRT 用逗号、VTT 用点，这里都认） */
export function parseCues(raw: string): SubtitleCue[] {
  const blocks = raw.replace(/\r\n?/g, "\n").replace(/^\uFEFF/, "").trim().split(/\n{2,}/);
  const cues: SubtitleCue[] = [];

  for (const block of blocks) {
    const lines = block.split("\n").map((l) => l.trimEnd());
    const timeIdx = lines.findIndex((l) => l.includes("-->"));
    if (timeIdx === -1) continue;

    const [left, right] = lines[timeIdx].split("-->");
    const start = parseTimestamp(left ?? "");
    // 右侧可能带 cue 设置（如 "00:00:03.000 align:start"），只取时间部分
    const end = parseTimestamp((right ?? "").trim().split(/\s+/)[0] ?? "");
    if (start === undefined || end === undefined || end <= start) continue;

    const text = lines
      .slice(timeIdx + 1)
      .join("\n")
      .trim();
    if (!text) continue;
    cues.push({ startSec: start, endSec: end, text });
  }

  return cues.sort((a, b) => a.startSec - b.startSec);
}

/** 把字幕裁到 [fromSec, fromSec+durationSec] 内，并把时间轴平移到段首 */
export function sliceCues(cues: SubtitleCue[], fromSec: number, durationSec: number): SubtitleCue[] {
  const toSec = fromSec + durationSec;
  return cues
    .filter((c) => c.endSec > fromSec && c.startSec < toSec)
    .map((c) => ({
      startSec: Math.max(0, c.startSec - fromSec),
      endSec: Math.min(durationSec, c.endSec - fromSec),
      text: c.text,
    }))
    // 少于 80ms 的残句直接丢，竖版片里只会闪一下
    .filter((c) => c.endSec - c.startSec >= 0.08);
}

/** 默认中文字体：按平台挑一个系统里肯定有的 */
export function resolveSubtitleFont(): string {
  if (process.platform === "win32") return "Microsoft YaHei";
  if (process.platform === "darwin") return "PingFang SC";
  return "Noto Sans CJK SC";
}

function assTime(sec: number): string {
  const totalCs = Math.round(Math.max(0, sec) * 100);
  const cs = totalCs % 100;
  const totalSec = Math.floor(totalCs / 100);
  const s = totalSec % 60;
  const m = Math.floor(totalSec / 60) % 60;
  const h = Math.floor(totalSec / 3600);
  const pad2 = (n: number) => String(n).padStart(2, "0");
  return `${h}:${pad2(m)}:${pad2(s)}.${pad2(cs)}`;
}

function escapeAssText(text: string): string {
  return text
    .replace(/[{}]/g, (ch) => (ch === "{" ? "(" : ")")) // 花括号是 ASS 覆盖标签，换掉更安全
    .replace(/\r\n?/g, "\n")
    .replace(/\n/g, "\\N");
}

export interface AssOptions {
  cues: SubtitleCue[];
  width: number;
  height: number;
  font?: string;
  /** 字号，默认按视频高度取 3.2% */
  fontSize?: number;
  /** 距底边距离，默认取高度 14%，避开抖音底部的文案/按钮区 */
  marginBottomPct?: number;
  bold?: boolean;
}

export function buildAss(opts: AssOptions): string {
  const { width, height } = opts;
  const font = opts.font ?? resolveSubtitleFont();
  const fontSize = Math.round(opts.fontSize ?? Math.max(18, height * 0.032));
  const marginLR = Math.round(width * 0.06);
  const marginV = Math.round(height * (opts.marginBottomPct ?? 0.14));
  const outline = Math.max(2, Math.round(fontSize * 0.07));
  const shadow = Math.max(1, Math.round(outline * 0.6));

  const header = [
    "[Script Info]",
    "ScriptType: v4.00+",
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    "WrapStyle: 0",
    "ScaledBorderAndShadow: yes",
    "YCbCr Matrix: TV.709",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, " +
      "Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, " +
      "Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    // 白字黑边，Alignment=2 底部居中
    `Style: Default,${font},${fontSize},&H00FFFFFF,&H000000FF,&H00000000,&H80000000,` +
      `${opts.bold === false ? 0 : -1},0,0,0,100,100,0,0,1,${outline},${shadow},2,` +
      `${marginLR},${marginLR},${marginV},1`,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ];

  const events = opts.cues.map(
    (c) =>
      `Dialogue: 0,${assTime(c.startSec)},${assTime(c.endSec)},Default,,0,0,0,,${escapeAssText(c.text)}`,
  );

  return `${[...header, ...events].join("\n")}\n`;
}

export interface PrepareSubtitleOptions {
  /** SRT / VTT 文本，或已经是 ASS 的完整内容 */
  text?: string;
  /** 字幕文件绝对路径（.srt/.vtt/.ass） */
  filePath?: string;
  font?: string;
  width: number;
  height: number;
  /** 输出目录（会被创建） */
  outDir: string;
  /** 输出文件名，必须是不含空格与逗号的纯 ASCII */
  fileName: string;
  /** 只取某一段窗口（分镜拼长片时用），时间轴会平移到段首 */
  window?: { startSec: number; durationSec: number };
}

/**
 * 生成可直接交给 ffmpeg 的 ASS 文件，返回绝对路径。
 * 没有任何字幕内容时返回 undefined（不算错误）。
 */
export async function prepareSubtitleFile(opts: PrepareSubtitleOptions): Promise<string | undefined> {
  let raw: string | undefined;
  if (opts.text && opts.text.trim()) raw = opts.text;
  else if (opts.filePath) raw = await fs.readFile(opts.filePath, "utf8");
  if (!raw || !raw.trim()) return undefined;

  const outDir = opts.outDir;
  const outPath = path.join(outDir, opts.fileName);
  await fs.mkdir(outDir, { recursive: true });

  // 已经是 ASS 就原样落盘，保留用户自己的样式
  if (/^\s*\[Script Info\]/i.test(raw)) {
    await fs.writeFile(outPath, raw, "utf8");
    return outPath;
  }

  let cues = parseCues(raw);
  if (cues.length === 0) {
    throw new Error(
      "没从字幕里解析出任何时间轴。需要 SRT/VTT 格式，形如：\n" +
        "1\n00:00:01,000 --> 00:00:03,000\n第一句字幕",
    );
  }

  if (opts.window) {
    cues = sliceCues(cues, opts.window.startSec, opts.window.durationSec);
    if (cues.length === 0) return undefined;
  }

  await fs.writeFile(
    outPath,
    buildAss({ cues, width: opts.width, height: opts.height, font: opts.font }),
    "utf8",
  );
  return outPath;
}

/** 生成一个纯 ASCII 的文件名，避免 filtergraph 里出现空格/逗号/中文 */
export function subtitleFileName(stem: string): string {
  const safe = stem.replace(/[^A-Za-z0-9_-]/g, "");
  return `${safe || "subs"}.ass`;
}

/** 兜底：给临时字幕目录挑一个稳定的位置 */
export function defaultSubtitleDir(tag: string): string {
  return path.join(os.tmpdir(), "mcp-video", `subs-${tag.replace(/[^A-Za-z0-9_-]/g, "")}`);
}
