import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { slugify } from "../src/env.js";
import { isCancelled, CancelledError, TRANSITION_TYPES } from "../src/render.js";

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

describe("转场类型", () => {
  it("包含最常用的几个，且没有重复项", () => {
    for (const name of ["fade", "dissolve", "fadeblack", "slideleft", "wipeleft"]) {
      assert.ok((TRANSITION_TYPES as readonly string[]).includes(name), `缺少 ${name}`);
    }
    assert.equal(new Set(TRANSITION_TYPES).size, TRANSITION_TYPES.length);
  });
});
