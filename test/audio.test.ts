import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AUDIO_OUT_LABEL, buildAudioGraph } from "../src/audio.js";

/** 滤镜图断言的公共尾巴：结尾必须是 [xxx]...[aout] */
function endsWithOut(graph: string): boolean {
  return graph.endsWith(`[${AUDIO_OUT_LABEL}]`);
}

describe("buildAudioGraph", () => {
  it("没有任何音频输入时返回 undefined", () => {
    assert.equal(buildAudioGraph({}), undefined);
    assert.equal(buildAudioGraph({ voice: false, bgm: false }), undefined);
  });

  it("只有旁白：走 1 号输入，输出标签固定 aout", () => {
    const g = buildAudioGraph({ voice: true, fadeInSec: 0, fadeOutSec: 0, loudnormLufs: false });
    assert.ok(g);
    assert.ok(g.includes("[1:a]aformat=sample_rates=48000:channel_layouts=stereo,volume=1[voice]"));
    assert.ok(endsWithOut(g));
  });

  it("只有 BGM：BGM 占 1 号输入", () => {
    const g = buildAudioGraph({ bgm: true, loudnormLufs: false, fadeInSec: 0, fadeOutSec: 0 });
    assert.ok(g);
    assert.ok(g.includes("[1:a]"));
    assert.ok(!g.includes("[2:a]"));
    assert.ok(g.includes("volume=0.25"));
  });

  it("旁白 + BGM：默认开启 ducking 与 amix", () => {
    const g = buildAudioGraph({ voice: true, bgm: true, voiceVolume: 1, bgmVolume: 0.3, loudnormLufs: false });
    assert.ok(g);
    // 旁白 = 1 号，BGM = 2 号
    assert.ok(g.includes("[1:a]"));
    assert.ok(g.includes("[2:a]"));
    assert.ok(g.includes("volume=0.3"));
    assert.ok(g.includes("[voice]asplit=2[voiceMix][voiceKey]"));
    assert.ok(g.includes("sidechaincompress="));
    assert.ok(g.includes("amix=inputs=2:duration=first:normalize=0"));
  });

  it("关掉 ducking 后没有 sidechain，也没有 asplit", () => {
    const g = buildAudioGraph({ voice: true, bgm: true, duckBgm: false, loudnormLufs: false });
    assert.ok(g);
    assert.ok(!g.includes("sidechaincompress"));
    assert.ok(!g.includes("asplit"));
    assert.ok(g.includes("[voice][bgm]amix=inputs=2:duration=first:normalize=0"));
  });

  it("淡入按给定秒数，淡出起点 = 片长 − 淡出时长", () => {
    const g = buildAudioGraph({
      voice: true,
      durationSec: 10,
      fadeInSec: 0.4,
      fadeOutSec: 1.5,
      loudnormLufs: false,
    });
    assert.ok(g);
    assert.ok(g.includes("afade=t=in:st=0:d=0.4"));
    assert.ok(g.includes("afade=t=out:st=8.5:d=1.5"));
  });

  it("淡出秒数超过片长时夹到片长，起点不小于 0", () => {
    const g = buildAudioGraph({ voice: true, durationSec: 1, fadeInSec: 0, fadeOutSec: 3, loudnormLufs: false });
    assert.ok(g);
    assert.ok(g.includes("afade=t=out:st=0:d=1"));
  });

  it("没给片长时不做淡出（避免淡在片子中间）", () => {
    const g = buildAudioGraph({ voice: true, fadeInSec: 0.3, fadeOutSec: 0.5, loudnormLufs: false });
    assert.ok(g);
    assert.ok(g.includes("afade=t=in:st=0:d=0.3"));
    assert.ok(!g.includes("afade=t=out"));
  });

  it("fade 为 0 时整段不出现 afade", () => {
    const g = buildAudioGraph({ voice: true, durationSec: 5, fadeInSec: 0, fadeOutSec: 0, loudnormLufs: false });
    assert.ok(g);
    assert.ok(!g.includes("afade"));
  });

  it("默认做 −14 LUFS 归一化，并在其后补 48k 重采样", () => {
    const g = buildAudioGraph({ voice: true });
    assert.ok(g);
    assert.ok(g.includes("loudnorm=I=-14:TP=-1:LRA=11"));
    assert.ok(g.includes("aresample=48000"));
    // loudnorm 必须在 aresample 之前
    assert.ok(g.indexOf("loudnorm") < g.indexOf("aresample=48000"));
  });

  it("loudnormLufs 可自定义，false 则完全关闭", () => {
    assert.ok(buildAudioGraph({ voice: true, loudnormLufs: -16 })?.includes("loudnorm=I=-16"));
    assert.ok(!buildAudioGraph({ voice: true, loudnormLufs: false })?.includes("loudnorm"));
  });

  it("音量做定点处理，不把浮点噪声写进滤镜串", () => {
    const g = buildAudioGraph({ voice: true, bgm: true, bgmVolume: 0.1 + 0.2, loudnormLufs: false });
    assert.ok(g);
    assert.ok(g.includes("volume=0.3"));
    assert.ok(!g.includes("0.30000000000000004"));
  });

  it("自定义输入索引被尊重", () => {
    const g = buildAudioGraph({ voice: true, bgm: true, voiceIndex: 3, bgmIndex: 4, loudnormLufs: false });
    assert.ok(g);
    assert.ok(g.includes("[3:a]"));
    assert.ok(g.includes("[4:a]"));
    assert.ok(!g.includes("[1:a]"));
  });

  it("附加音轨按绝对秒延迟并按片长补齐", () => {
    const g = buildAudioGraph({
      tracks: [{ index: 3, atSec: 2.5, volume: 0.6, fadeInSec: 0.2, fadeOutSec: 0.5 }],
      durationSec: 8,
      loudnormLufs: false,
      fadeInSec: 0,
      fadeOutSec: 0,
    });
    assert.ok(g);
    assert.ok(g.includes("[3:a]"));
    assert.ok(g.includes("adelay=2500|2500"));
    assert.ok(g.includes("volume=0.6"));
    assert.ok(g.includes("afade=t=in:st=2.5:d=0.2"));
    assert.ok(g.includes("apad=whole_dur=8"));
    assert.ok(g.includes("atrim=duration=8"));
  });

  it("附加音轨与旁白可一起混音", () => {
    const g = buildAudioGraph({
      voice: true,
      tracks: [{ index: 4, atSec: 3 }],
      loudnormLufs: false,
      fadeInSec: 0,
      fadeOutSec: 0,
    });
    assert.ok(g);
    assert.ok(g.includes("[1:a]"));
    assert.ok(g.includes("[4:a]"));
    assert.ok(g.includes("amix=inputs=2:duration=longest:normalize=0"));
  });
});
