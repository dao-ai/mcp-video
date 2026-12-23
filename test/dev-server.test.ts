import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  discoverDevServer,
  findNextAppDir,
  isPidAlive,
  lockToUrl,
  probeUrl,
} from "../src/dev-server.js";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-video-devlock-"));

function makeApp(name: string, lock: Record<string, unknown> | null): string {
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(path.join(dir, ".next", "dev"), { recursive: true });
  if (lock) fs.writeFileSync(path.join(dir, ".next", "dev", "lock"), JSON.stringify(lock));
  return dir;
}

const savedEnv = {
  baseUrl: process.env.VIDEO_MCP_BASE_URL,
  appDir: process.env.VIDEO_MCP_NEXT_APP_DIR,
};

before(() => {
  delete process.env.VIDEO_MCP_BASE_URL;
  delete process.env.VIDEO_MCP_NEXT_APP_DIR;
});

after(() => {
  if (savedEnv.baseUrl === undefined) delete process.env.VIDEO_MCP_BASE_URL;
  else process.env.VIDEO_MCP_BASE_URL = savedEnv.baseUrl;
  if (savedEnv.appDir === undefined) delete process.env.VIDEO_MCP_NEXT_APP_DIR;
  else process.env.VIDEO_MCP_NEXT_APP_DIR = savedEnv.appDir;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("dev lock 解析", () => {
  it("从 appUrl 取地址并去掉尾斜杠", () => {
    assert.equal(
      lockToUrl({ pid: 1, appUrl: "http://localhost:3001/", lockPath: "x" }),
      "http://localhost:3001",
    );
  });

  it("没 appUrl 时按端口拼；绑 0.0.0.0 要换成 localhost", () => {
    assert.equal(lockToUrl({ pid: 1, port: 4000, hostname: "0.0.0.0", lockPath: "x" }), "http://localhost:4000");
    assert.equal(lockToUrl({ pid: 1, port: 4000, hostname: "127.0.0.1", lockPath: "x" }), "http://127.0.0.1:4000");
  });

  it("既没 appUrl 也没端口就放弃", () => {
    assert.equal(lockToUrl({ pid: 1, lockPath: "x" }), undefined);
  });

  it("能判断本进程活着、随机大 pid 已退出", () => {
    assert.equal(isPidAlive(process.pid), true);
    assert.equal(isPidAlive(999_999_999), false);
    assert.equal(isPidAlive(0), false);
  });
});

describe("findNextAppDir", () => {
  it("从子目录向上找到带 .next/dev/lock 的项目根", () => {
    const app = makeApp("app-upward", { pid: process.pid, port: 3002 });
    const deep = path.join(app, "src", "components");
    fs.mkdirSync(deep, { recursive: true });
    assert.equal(findNextAppDir(deep), path.resolve(app));
  });

  it("仓库根下 Next 应用在 site/ 子目录时也能找到", () => {
    const repo = path.join(tmpRoot, "repo-nested");
    const app = path.join(repo, "site");
    fs.mkdirSync(path.join(app, ".next", "dev"), { recursive: true });
    fs.writeFileSync(path.join(app, ".next", "dev", "lock"), JSON.stringify({ pid: process.pid, port: 3000 }));
    assert.equal(findNextAppDir(repo), path.resolve(app));
  });

  it("没有任何 lock 时返回 undefined", () => {
    const empty = path.join(tmpRoot, "empty");
    fs.mkdirSync(empty, { recursive: true });
    // 向上会走到系统临时目录，那里不会有 .next/dev/lock
    const found = findNextAppDir(empty, 2);
    assert.ok(found === undefined || !found.startsWith(empty));
  });
});

describe("discoverDevServer 优先级", () => {
  it("存活 lock 优先于默认 3000", () => {
    const app = makeApp("app-alive", { pid: process.pid, port: 3917, appUrl: "http://localhost:3917" });
    process.env.VIDEO_MCP_NEXT_APP_DIR = app;
    const state = discoverDevServer(app);
    assert.equal(state.source, "lock");
    assert.equal(state.url, "http://localhost:3917");
    assert.equal(state.pidAlive, true);
    delete process.env.VIDEO_MCP_NEXT_APP_DIR;
  });

  it("进程已退出的 lock 被当作残留，回落默认地址并给出说明", () => {
    const app = makeApp("app-dead", { pid: 999_999_999, port: 3999 });
    process.env.VIDEO_MCP_NEXT_APP_DIR = app;
    const state = discoverDevServer(app);
    assert.equal(state.source, "default");
    assert.equal(state.url, "http://localhost:3000");
    assert.equal(state.pidAlive, false);
    assert.match(state.note ?? "", /残留/);
    delete process.env.VIDEO_MCP_NEXT_APP_DIR;
  });

  it("VIDEO_MCP_BASE_URL 永远优先，但会提示 lock 在别的端口", () => {
    const app = makeApp("app-env", { pid: process.pid, port: 3210 });
    process.env.VIDEO_MCP_NEXT_APP_DIR = app;
    process.env.VIDEO_MCP_BASE_URL = "http://localhost:4000/";
    const state = discoverDevServer(app);
    assert.equal(state.source, "env");
    assert.equal(state.url, "http://localhost:4000");
    assert.match(state.note ?? "", /3210/);
    delete process.env.VIDEO_MCP_BASE_URL;
    delete process.env.VIDEO_MCP_NEXT_APP_DIR;
  });
});

describe("probeUrl", () => {
  it("连接不上的地址返回 ok=false 而不是抛错", async () => {
    const result = await probeUrl("http://127.0.0.1:9/none", 1_500);
    assert.equal(result.ok, false);
    assert.ok(result.error);
  });
});
