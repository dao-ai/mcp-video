import assert from "node:assert/strict";
import { describe, it } from "node:test";
import path from "node:path";
import { buildDouyinPublishArgs } from "../src/publisher.js";

describe("抖音发布安全参数", () => {
  it("默认只检查登录，不传发布或包目录参数", () => {
    assert.deepEqual(buildDouyinPublishArgs({ checkLogin: true }), ["--check"]);
  });

  it("显式发布时包含发布包和点击发布参数", () => {
    const args = buildDouyinPublishArgs({
      packDir: "D:\\packs\\demo",
      publish: true,
    });
    assert.equal(args[0], "--from-pack");
    assert.equal(args[1], path.resolve("D:\\packs\\demo"));
    assert.deepEqual(args.slice(2), ["--click-publish"]);
  });

  it("不传包目录就拒绝发布模式", () => {
    assert.throws(() => buildDouyinPublishArgs({ publish: true }), /发布需要 packDir/);
  });
});
