import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { slugify } from "../src/env.js";
import {
  isCancelled,
  CancelledError,
  planShards,
  planSizeTargets,
  SIZE_PRESETS,
  TRANSITION_TYPES,
} from "../src/render.js";

describe("slugify", () => {
  it("空格与路径非法字符换成短横线", () => {
    assert.equal(slugify("我的 视频 v2"), "我的-视频-v2");
    assert.equal(slugify("a/b\\c:d*e?f\"g<h>i|j"), "a-b-c-d-e-f-g-h-i-j");
  });

  it("连续短横线合并、首尾短横线去掉", () => {
    assert.equal(slugify("  --demo --  "), "demo");
    assert.equal(slugify("a   b"), "a-b");
  });

  it("清洗后为空时给一个带时间戳的兜底名", () => {
    const name = slugify("***");
    assert.match(name, /^video-\d+$/);
  });
});

describe("取消语义", () => {
  it("CancelledError 能被 isCancelled 认出来", () => {
    assert.equal(isCancelled(new CancelledError()), true);
    // 跨包里 name 相同也算（防止 instanceof 在打包后失效）
    const foreign = new Error("x");
    foreign.name = "CancelledError";
    assert.equal(isCancelled(foreign), true);
  });

  it("普通错误不会被误判成取消", () => {
    assert.equal(isCancelled(new Error("ffmpeg 挂了")), false);
    assert.equal(isCancelled("字符串"), false);
    assert.equal(isCancelled(undefined), false);
  });
});

describe("分片切分", () => {
  it("单分片就是整段", () => {
    assert.deepEqual(planShards(450, 1), [{ from: 0, to: 450 }]);
  });

  it("整除时每片帧数相等且首尾相接", () => {
    assert.deepEqual(planShards(450, 3), [
      { from: 0, to: 150 },
      { from: 150, to: 300 },
      { from: 300, to: 450 },
    ]);
  });

  it("除不尽时最后一片收短，总帧数不变、区间不重叠", () => {
    const plan = planShards(100, 3);
    assert.deepEqual(plan, [
      { from: 0, to: 34 },
      { from: 34, to: 68 },
      { from: 68, to: 100 },
    ]);
    const total = plan.reduce((sum, b) => sum + (b.to - b.from), 0);
    assert.equal(total, 100);
    for (let i = 1; i < plan.length; i += 1) assert.equal(plan[i].from, plan[i - 1].to);
  });

  it("分片数不超过帧数，也不超过 4", () => {
    assert.equal(planShards(2, 4).length, 2);
    assert.equal(planShards(1000, 9).length, 4);
    assert.deepEqual(planShards(1, 4), [{ from: 0, to: 1 }]);
  });
});

describe("转场类型", () => {
  it("包含最常用的几个，且没有重复项", () => {
    for (const name of ["fade", "dissolve", "fadeblack", "slideleft", "wipeleft"]) {
      assert.ok((TRANSITION_TYPES as readonly string[]).includes(name), `缺少 ${name}`);
    }
    assert.equal(new Set(TRANSITION_TYPES).size, TRANSITION_TYPES.length);
  });
});

describe("多比例一次出", () => {
  it("不给 sizes 时退回单份，自定义宽高优先于预设", () => {
    assert.deepEqual(planSizeTargets(undefined, "square", undefined, undefined), [
      { width: 1080, height: 1080, tag: undefined },
    ]);
    assert.deepEqual(planSizeTargets(undefined, "vertical", 720, 1280), [
      { width: 720, height: 1280, tag: undefined },
    ]);
  });

  it("按给定顺序逐份出，tag 就是预设名（拿来做文件名后缀）", () => {
    assert.deepEqual(planSizeTargets(["vertical", "square", "landscape"], undefined, undefined, undefined), [
      { width: 1080, height: 1920, tag: "vertical" },
      { width: 1080, height: 1080, tag: "square" },
      { width: 1920, height: 1080, tag: "landscape" },
    ]);
  });

  it("sizes 只给一个也照它来，空数组等同没给", () => {
    assert.deepEqual(planSizeTargets(["portrait"], undefined, undefined, undefined), [
      { width: 1080, height: 1350, tag: "portrait" },
    ]);
    assert.deepEqual(planSizeTargets([], "landscape", undefined, undefined), [
      { width: 1920, height: 1080, tag: undefined },
    ]);
  });

  it("四个预设都不重复，宽高都是偶数（x264 / VP9 都要求）", () => {
    const views = Object.values(SIZE_PRESETS);
    for (const v of views) {
      assert.equal(v.width % 2, 0);
      assert.equal(v.height % 2, 0);
    }
    assert.equal(new Set(views.map((v) => `${v.width}x${v.height}`)).size, views.length);
  });
});
