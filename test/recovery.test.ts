import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { recoverStatusAfterRestart } from "../src/recovery.js";

describe("任务进程恢复", () => {
  it("产物已落盘时重启后恢复为完成", () => {
    assert.equal(recoverStatusAfterRestart("running", true), "done");
  });

  it("产物不存在时运行中或排队任务恢复为 interrupted", () => {
    assert.equal(recoverStatusAfterRestart("running", false), "interrupted");
    assert.equal(recoverStatusAfterRestart("queued", false), "interrupted");
  });

  it("取消和失败状态保持原状态", () => {
    assert.equal(recoverStatusAfterRestart("cancelled", false), "cancelled");
    assert.equal(recoverStatusAfterRestart("error", false), "error");
  });
});
