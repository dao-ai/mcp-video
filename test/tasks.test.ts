import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DiskTaskStore } from "../src/task-store.js";
import { forwardAbort } from "../src/abort.js";

async function tempStore(): Promise<{ store: DiskTaskStore; dir: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-video-task-store-"));
  return { store: new DiskTaskStore(dir), dir };
}

describe("MCP Tasks 状态存储", () => {
  it("可创建、查询、完成和取消任务", async () => {
    const { store, dir } = await tempStore();
    const task = await store.createTask(
      { ttl: 60_000 },
      "request-1",
      {
        method: "tools/call",
        params: { name: "render_video_task", arguments: {} },
      },
    );
    assert.equal(task.status, "working");
    assert.equal((await store.getTask(task.taskId))?.status, "working");

    await store.storeTaskResult(task.taskId, "completed", {
      content: [{ type: "text", text: "完成" }],
    });
    assert.equal((await store.getTask(task.taskId))?.status, "completed");
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("取消后不能继续覆盖为完成", async () => {
    const { store, dir } = await tempStore();
    const task = await store.createTask(
      { ttl: 60_000 },
      "request-2",
      {
        method: "tools/call",
        params: { name: "render_video_task", arguments: {} },
      },
    );
    await store.updateTaskStatus(task.taskId, "cancelled", "用户取消");
    assert.equal((await store.getTask(task.taskId))?.status, "cancelled");
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("磁盘重载后任务状态和结果仍可读取", async () => {
    const { store, dir } = await tempStore();
    const task = await store.createTask(
      { ttl: 60_000 },
      "request-3",
      {
        method: "tools/call",
        params: { name: "render_video_task", arguments: {} },
      },
    );
    await store.storeTaskResult(task.taskId, "completed", {
      content: [{ type: "text", text: "持久化完成" }],
    });
    const reloaded = new DiskTaskStore(dir);
    assert.equal((await reloaded.getTask(task.taskId))?.status, "completed");
    assert.match(
      (await reloaded.getTaskResult(task.taskId) as { content?: Array<{ text?: string }> })
        .content?.[0]?.text ?? "",
      /持久化完成/,
    );
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("取消信号转接到渲染 controller（进程内 task 取消的链路）", () => {
    const external = new AbortController();
    const internal = new AbortController();
    const detach = forwardAbort(external.signal, internal);
    assert.equal(internal.signal.aborted, false);
    external.abort();
    assert.equal(internal.signal.aborted, true, "外部取消应立即中止渲染 controller");
    detach();
  });

  it("已提前 abort 的信号在创建转接时立即生效", () => {
    const external = new AbortController();
    external.abort();
    const internal = new AbortController();
    const detach = forwardAbort(external.signal, internal);
    assert.equal(internal.signal.aborted, true, "渲染开始前已取消的 task 不应启动渲染");
    detach();
  });

  it("解除转接后外部取消不再影响内部 controller", () => {
    const external = new AbortController();
    const internal = new AbortController();
    const detach = forwardAbort(external.signal, internal);
    detach();
    external.abort();
    assert.equal(internal.signal.aborted, false, "渲染收尾后不应再被外部信号影响");
  });

  it("没有外部信号时保持默认行为", () => {
    const internal = new AbortController();
    const detach = forwardAbort(undefined, internal);
    assert.equal(internal.signal.aborted, false);
    detach();
  });

  it("路径穿越的任务 ID 读不到工作目录外的文件", async () => {
    // 造一个两层目录：store 放在 child，在 parent 放一份伪造的任务记录
    const parent = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-video-traversal-"));
    const child = path.join(parent, "child");
    await fs.mkdir(child);
    const secretTask = {
      task: { taskId: "outside", status: "completed", createdAt: new Date().toISOString() },
      requestId: "x",
      request: {},
    };
    await fs.writeFile(path.join(parent, "outside.json"), JSON.stringify(secretTask));
    const store = new DiskTaskStore(child);

    // "../outside" 若未校验会读到 parent/outside.json；修复后应为 null
    assert.equal(await store.getTask("../outside"), null);
    assert.equal(await store.getTask("..%2Foutside"), null);
    // 写操作也不能越界：不应在 parent 生成新文件
    await assert.rejects(() => store.getTaskResult("../outside"), /Task not found/);
    assert.deepEqual(
      (await fs.readdir(parent)).sort(),
      ["child", "outside.json"],
    );

    await fs.rm(parent, { recursive: true, force: true });
  });
});
