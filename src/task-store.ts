import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type {
  Request,
  RequestId,
  Result,
  Task,
  TaskStatus,
} from "@modelcontextprotocol/sdk/types.js";
import type {
  CreateTaskOptions,
  TaskStore,
} from "@modelcontextprotocol/sdk/experimental/tasks/interfaces.js";

interface StoredTask {
  task: Task;
  result?: Result;
  sessionId?: string;
  requestId: RequestId;
  request: Request;
}

export class DiskTaskStore implements TaskStore {
  constructor(private readonly dir: string) {}

  private file(taskId: string): string {
    // taskId 来自客户端（tasks/get、tasks/result 等），必须限制为安全字符，
    // 否则 ".." 或路径分隔符会让它读到工作目录外的任意 .json 文件。
    if (!/^[A-Za-z0-9_-]+$/.test(taskId)) {
      throw new Error(`非法的任务 ID：${taskId}`);
    }
    return path.join(this.dir, `${taskId}.json`);
  }

  private async ensureDir(): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true });
  }

  private async read(taskId: string): Promise<StoredTask | undefined> {
    try {
      return JSON.parse(await fs.readFile(this.file(taskId), "utf8")) as StoredTask;
    } catch {
      return undefined;
    }
  }

  private async write(record: StoredTask): Promise<void> {
    await this.ensureDir();
    await fs.writeFile(this.file(record.task.taskId), JSON.stringify(record, null, 2), "utf8");
  }

  private expired(record: StoredTask, now = Date.now()): boolean {
    if (record.task.ttl === null) return false;
    const expires = Date.parse(record.task.createdAt) + record.task.ttl;
    return now >= expires;
  }

  async createTask(
    taskParams: CreateTaskOptions,
    requestId: RequestId,
    request: Request,
    sessionId?: string,
  ): Promise<Task> {
    await this.ensureDir();
    const now = new Date().toISOString();
    const task: Task = {
      taskId: randomUUID().replaceAll("-", ""),
      status: "working",
      createdAt: now,
      lastUpdatedAt: now,
      ttl: taskParams.ttl ?? null,
      pollInterval: taskParams.pollInterval,
    };
    await this.write({
      task,
      sessionId,
      requestId,
      request,
    });
    return task;
  }

  async getTask(taskId: string, sessionId?: string): Promise<Task | null> {
    const record = await this.read(taskId);
    if (!record) return null;
    if (sessionId && record.sessionId && record.sessionId !== sessionId) return null;
    if (this.expired(record)) {
      await fs.rm(this.file(taskId), { force: true }).catch(() => undefined);
      return null;
    }
    return record.task;
  }

  async storeTaskResult(
    taskId: string,
    status: "completed" | "failed",
    result: Result,
    sessionId?: string,
  ): Promise<void> {
    const record = await this.read(taskId);
    if (!record) throw new Error(`Task not found: ${taskId}`);
    if (sessionId && record.sessionId && record.sessionId !== sessionId) {
      throw new Error(`Task not found: ${taskId}`);
    }
    record.result = result;
    record.task.status = status;
    record.task.statusMessage =
      status === "completed" ? "渲染已完成" : "渲染失败";
    record.task.lastUpdatedAt = new Date().toISOString();
    await this.write(record);
  }

  async getTaskResult(taskId: string, sessionId?: string): Promise<Result> {
    const record = await this.read(taskId);
    if (!record) throw new Error(`Task not found: ${taskId}`);
    if (sessionId && record.sessionId && record.sessionId !== sessionId) {
      throw new Error(`Task not found: ${taskId}`);
    }
    if (!record.result) throw new Error(`Task result unavailable: ${taskId}`);
    return record.result;
  }

  async updateTaskStatus(
    taskId: string,
    status: TaskStatus,
    statusMessage?: string,
    sessionId?: string,
  ): Promise<void> {
    const record = await this.read(taskId);
    if (!record) throw new Error(`Task not found: ${taskId}`);
    if (sessionId && record.sessionId && record.sessionId !== sessionId) {
      throw new Error(`Task not found: ${taskId}`);
    }
    record.task.status = status;
    record.task.statusMessage = statusMessage;
    record.task.lastUpdatedAt = new Date().toISOString();
    await this.write(record);
  }

  async listTasks(
    cursor?: string,
    sessionId?: string,
  ): Promise<{ tasks: Task[]; nextCursor?: string }> {
    await this.ensureDir();
    const entries = await fs.readdir(this.dir).catch(() => [] as string[]);
    const records: StoredTask[] = [];
    for (const name of entries.filter((item) => item.endsWith(".json"))) {
      const record = await this.read(name.replace(/\.json$/, ""));
      if (!record) continue;
      if (sessionId && record.sessionId && record.sessionId !== sessionId) continue;
      if (this.expired(record)) {
        await fs.rm(this.file(record.task.taskId), { force: true }).catch(() => undefined);
        continue;
      }
      records.push(record);
    }
    records.sort((a, b) => b.task.createdAt.localeCompare(a.task.createdAt));
    const start = cursor ? Math.max(0, Number(cursor) || 0) : 0;
    const page = records.slice(start, start + 100);
    const next = start + page.length < records.length ? String(start + page.length) : undefined;
    return { tasks: page.map((record) => record.task), nextCursor: next };
  }

  async cleanup(): Promise<void> {
    await this.ensureDir();
    const entries = await fs.readdir(this.dir).catch(() => [] as string[]);
    await Promise.all(entries.filter((name) => name.endsWith(".json")).map(async (name) => {
      const taskId = name.replace(/\.json$/, "");
      const record = await this.read(taskId);
      if (record && this.expired(record)) {
        await fs.rm(this.file(taskId), { force: true }).catch(() => undefined);
      }
    }));
  }
}
