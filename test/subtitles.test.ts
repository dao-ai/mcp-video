import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  buildAss,
  parseCues,
  prepareSubtitleFile,
  sliceCues,
  subtitleFileName,
} from "../src/subtitles.js";

const SRT = `1
00:00:00,500 --> 00:00:02,000
第一句

2
00:00:02,400 --> 00:00:04,250
第二句 两行
换行也保留`;

const VTT = `WEBVTT

00:00:01.000 --> 00:00:02.500 align:start position:10%
VTT 第一句

00:00:03.000 --> 00:00:04.000
VTT 第二句`;

describe("parseCues", () => {
  it("解析 SRT 的开始/结束时间与多行文本", () => {
    const cues = parseCues(SRT);
    assert.equal(cues.length, 2);
    assert.equal(cues[0].startSec, 0.5);
    assert.equal(cues[0].endSec, 2);
    assert.equal(cues[0].text, "第一句");
    assert.equal(cues[1].startSec, 2.4);
    assert.equal(cues[1].endSec, 4.25);
    assert.equal(cues[1].text, "第二句 两行\n换行也保留");
  });

  it("解析 WebVTT（点号毫秒 + 序列号 + cue 设置）", () => {
    const cues = parseCues(VTT);
    assert.equal(cues.length, 2);
    assert.equal(cues[0].startSec, 1);
    assert.equal(cues[0].endSec, 2.5);
    assert.equal(cues[1].text, "VTT 第二句");
  });

  it("按开始时间排序，乱序输入也稳", () => {
    const cues = parseCues(`1
00:00:05,000 --> 00:00:06,000
后

2
00:00:01,000 --> 00:00:02,000
前`);
    assert.deepEqual(
      cues.map((c) => c.text),
      ["前", "后"],
    );
  });

  it("忽略没有时间轴 / 结束早于开始 / 空文本的块", () => {
    assert.equal(parseCues("就是一段普通文字").length, 0);
    assert.equal(
      parseCues(`1
00:00:05,000 --> 00:00:02,000
倒着的`).length,
      0,
    );
    assert.equal(
      parseCues(`1
00:00:01,000 --> 00:00:02,000`).length,
      0,
    );
  });

  it("带 BOM 与 CRLF 也能解析", () => {
    const raw = `\uFEFF1\r\n00:00:01,000 --> 00:00:02,000\r\n带 BOM\r\n`;
    const cues = parseCues(raw);
    assert.equal(cues.length, 1);
    assert.equal(cues[0].text, "带 BOM");
  });
});

describe("sliceCues", () => {
  const cues = parseCues(SRT);

  it("裁到窗口内并把时间轴平移到段首", () => {
    // 窗口 [2.0, 5.0)：第一句末尾 2.0 正好被排除，第二句整体落在 0.4–2.25
    const sliced = sliceCues(cues, 2, 3);
    assert.equal(sliced.length, 1);
    assert.ok(Math.abs(sliced[0].startSec - 0.4) < 1e-9);
    assert.ok(Math.abs(sliced[0].endSec - 2.25) < 1e-9);
  });

  it("跨窗口的句子被截断到边界", () => {
    // 窗口 [0, 1.0)：第一句从 0.5 开始，被截成 0.5–1.0
    const sliced = sliceCues(cues, 0, 1);
    assert.equal(sliced.length, 1);
    assert.equal(sliced[0].startSec, 0.5);
    assert.equal(sliced[0].endSec, 1);
  });

  it("窗口里没有字幕时返回空数组", () => {
    assert.equal(sliceCues(cues, 10, 2).length, 0);
  });

  it("短于 80ms 的残句被丢掉（避免闪一下）", () => {
    const sliced = sliceCues(parseCues(SRT), 4.2, 1);
    // 第二句 4.25 结束，窗口从 4.2 开始 → 只剩 50ms
    assert.equal(sliced.length, 0);
  });
});

describe("buildAss", () => {
  it("写对 PlayRes、底部居中和白字黑边", () => {
    const ass = buildAss({ cues: parseCues(SRT), width: 1080, height: 1920 });
    assert.match(ass, /\[Script Info\]/);
    assert.match(ass, /PlayResX: 1080/);
    assert.match(ass, /PlayResY: 1920/);
    assert.match(ass, /Dialogue: 0,0:00:00\.50,0:00:02\.00,Default/);
    // Style 行：白字 &H00FFFFFF、黑边 &H00000000、Alignment=2
    assert.match(ass, /&H00FFFFFF/);
    assert.match(ass, /&H00000000/);
    assert.match(ass, /,2,\d+,\d+,\d+,1$/m);
  });

  it("字号与边距按视频高度算，竖版片不会被顶到画外", () => {
    const small = buildAss({ cues: [], width: 1080, height: 1920 });
    const fontSize = Number(/Style: Default,[^,]*,(\d+),/.exec(small)?.[1]);
    assert.ok(fontSize >= 61 && fontSize <= 62, `字号 ${fontSize} 应约为 1920*0.032`);
    const marginV = Number(/Style: Default,.*?,[^,]*,(\d+),1$/m.exec(small)?.[1]);
    assert.ok(marginV >= 268 && marginV <= 269, `底边距 ${marginV} 应约为 1920*0.14`);
  });

  it("花括号转成括号（ASS 覆盖标签注入防护），换行转 \\N", () => {
    const ass = buildAss({
      cues: [{ startSec: 0, endSec: 1, text: "危险{\\fs120}标签\n第二行" }],
      width: 720,
      height: 1280,
    });
    assert.match(ass, /危险\(\\fs120\)标签\\N第二行/);
    assert.doesNotMatch(ass, /\{\\fs120\}/);
  });

  it("可覆盖字体与是否加粗", () => {
    const ass = buildAss({
      cues: [],
      width: 720,
      height: 1280,
      font: "Source Han Sans",
      bold: false,
    });
    assert.match(ass, /Style: Default,Source Han Sans,\d+,.*,0,0,0,0,100,100/);
  });
});

describe("prepareSubtitleFile", () => {
  let dir = "";
  before(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-video-test-"));
  });
  after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("SRT 文本 → .ass 文件，内容可被解析", async () => {
    const file = await prepareSubtitleFile({
      text: SRT,
      width: 1080,
      height: 1920,
      outDir: dir,
      fileName: "subs-test.ass",
    });
    assert.ok(file);
    const content = await fs.readFile(file, "utf8");
    assert.match(content, /PlayResY: 1920/);
    assert.equal((content.match(/^Dialogue:/gm) ?? []).length, 2);
  });

  it("窗口内没有字幕时返回 undefined，而不是抛错", async () => {
    const file = await prepareSubtitleFile({
      text: SRT,
      width: 1080,
      height: 1920,
      outDir: dir,
      fileName: "subs-empty.ass",
      window: { startSec: 30, durationSec: 2 },
    });
    assert.equal(file, undefined);
  });

  it("已经是 ASS 就原样落盘，保留用户样式", async () => {
    const ass = "[Script Info]\nPlayResX: 1080\nPlayResY: 1920\n";
    const file = await prepareSubtitleFile({
      text: ass,
      width: 1080,
      height: 1920,
      outDir: dir,
      fileName: "subs-passthrough.ass",
    });
    assert.ok(file);
    assert.equal(await fs.readFile(file, "utf8"), ass);
  });

  it("解析不出时间轴时给出可操作的报错", async () => {
    await assert.rejects(
      () =>
        prepareSubtitleFile({
          text: "这不是字幕",
          width: 1080,
          height: 1920,
          outDir: dir,
          fileName: "subs-bad.ass",
        }),
      /没从字幕里解析出任何时间轴/,
    );
  });
});

describe("subtitleFileName", () => {
  it("只留 ASCII 安全字符，避免 filtergraph 转义问题", () => {
    assert.equal(subtitleFileName("seg-1"), "seg-1.ass");
    assert.equal(subtitleFileName("中文 名称,带逗号"), "subs.ass");
    assert.equal(subtitleFileName("a b/c"), "abc.ass");
  });
});

