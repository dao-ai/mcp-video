import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  PAGE_AUDIO_CHANNELS,
  PAGE_AUDIO_SAMPLE_RATE,
  pageAudioInitScript,
  planPcmWindow,
  wavHeader,
} from "../src/page-audio.js";

describe("pageAudioInitScript", () => {
  it("覆盖 [startOffset, startOffset+duration] 再加一点尾巴", () => {
    const script = pageAudioInitScript({ durationSec: 6, startOffsetSec: 0 });
    assert.ok(script.includes("var SR = 48000"));
    assert.ok(script.includes("var SPAN = 6.500"), "6 秒片要渲到 6.5 秒，余下按片长截断");
    const offset = pageAudioInitScript({ durationSec: 2, startOffsetSec: 2 });
    assert.ok(offset.includes("var SPAN = 4.500"), "从第 2 秒起拍 2 秒，离线时间轴要覆盖 0~4 秒");
  });

  it("换掉 AudioContext 走离线渲染，并把 currentTime 接到虚拟时钟", () => {
    const script = pageAudioInitScript({ durationSec: 3 });
    assert.ok(script.includes("new Orig(2"), "固定立体声离线上下文");
    assert.ok(script.includes('Object.defineProperty(window, "AudioContext"'));
    assert.ok(script.includes('Object.defineProperty(window, "webkitAudioContext"'));
    assert.ok(script.includes('Object.defineProperty(ctx, "currentTime"'));
    assert.ok(script.includes("__mcpSetAudioClock"));
    assert.ok(script.includes("__mcpRenderPageAudio"));
    assert.ok(script.includes("__mcpReadPcm"));
  });

  it("离线上下文没有的方法都给无副作用实现，避免页面解锁声音时报错", () => {
    const script = pageAudioInitScript({ durationSec: 1 });
    assert.ok(script.includes("ctx.resume = function () { return Promise.resolve(); }"));
    assert.ok(script.includes("ctx.suspend = function () { return Promise.resolve(); }"));
    assert.ok(script.includes("ctx.createMediaStreamDestination"));
  });
});

describe("wavHeader", () => {
  it("生成 44 字节的标准 PCM 头", () => {
    const header = wavHeader(1000, PAGE_AUDIO_SAMPLE_RATE, PAGE_AUDIO_CHANNELS);
    assert.equal(header.length, 44);
    assert.equal(header.subarray(0, 4).toString("ascii"), "RIFF");
    assert.equal(header.subarray(8, 12).toString("ascii"), "WAVE");
    assert.equal(header.subarray(36, 40).toString("ascii"), "data");
    assert.equal(header.readUInt32LE(4), 36 + 1000);
    assert.equal(header.readUInt32LE(40), 1000);
    assert.equal(header.readUInt16LE(20), 1); // PCM
    assert.equal(header.readUInt16LE(22), 2); // 立体声
    assert.equal(header.readUInt32LE(24), 48000);
    assert.equal(header.readUInt32LE(28), 48000 * 2 * 2); // byte rate
    assert.equal(header.readUInt16LE(32), 4); // block align
    assert.equal(header.readUInt16LE(34), 16); // bits
  });
});

describe("planPcmWindow", () => {
  const sampleRate = 48000;

  it("从头取满：跳过 0 帧，不补静音", () => {
    const plan = planPcmWindow({ totalFrames: sampleRate * 7, sampleRate, startOffsetSec: 0, durationSec: 6 });
    assert.deepEqual(plan, {
      skipFrames: 0,
      takeFrames: sampleRate * 6,
      padFrames: 0,
      outFrames: sampleRate * 6,
    });
  });

  it("从第 2 秒起拍：跳过 2 秒，取 2 秒", () => {
    const plan = planPcmWindow({ totalFrames: sampleRate * 6, sampleRate, startOffsetSec: 2, durationSec: 2 });
    assert.equal(plan.skipFrames, sampleRate * 2);
    assert.equal(plan.takeFrames, sampleRate * 2);
    assert.equal(plan.padFrames, 0);
    assert.equal(plan.outFrames, sampleRate * 2);
  });

  it("离线时间轴不够长时用静音补齐，绝不缩短片长", () => {
    const plan = planPcmWindow({ totalFrames: sampleRate * 4, sampleRate, startOffsetSec: 3, durationSec: 5 });
    assert.equal(plan.skipFrames, sampleRate * 3);
    assert.equal(plan.takeFrames, sampleRate * 1);
    assert.equal(plan.padFrames, sampleRate * 4);
    assert.equal(plan.outFrames, sampleRate * 5);
  });

  it("偏移超出时间轴：整段静音而不是报错", () => {
    const plan = planPcmWindow({ totalFrames: 1000, sampleRate, startOffsetSec: 10, durationSec: 1 });
    assert.equal(plan.skipFrames, 1000);
    assert.equal(plan.takeFrames, 0);
    assert.equal(plan.outFrames, sampleRate);
  });
});
