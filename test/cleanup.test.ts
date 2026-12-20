import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { cleanOutputs, formatCleanResult, resolveCleanConfig } from "../src/cleanup.js";

const MB = 1024 * 1024;
const DAY = 86400000;

/** 造一个"某天前生成、大小 N 字节"的本服务产物 */
function makeOutput(dir: string, ageDays: number, sizeBytes = MB, name?: string): string {
  const stamp = Date.now() - Math.round(ageDays * DAY);
  const file = path.join(dir, name ?? `demo-${stamp}.mp4`);
  fs.writeFileSync(file, Buffer.alloc(sizeBytes));
  const when = new Date(stamp);
  fs.utimesSync(file, when, when);
  return file;
}

describe("resolveCleanConfig", () => {
  const keys = ["VIDEO_MCP_OUTPUT_QUOTA_GB", "VIDEO_MCP_OUTPUT_KEEP_DAYS", "VIDEO_MCP_KEEP_LATEST"];
  let saved: Record<string, string | undefined> = {};
  before(() => {
    saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  });
  after(() => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
  beforeEach(() => {
    for (const k of keys) delete process.env[k];
  });

  it("默认 5 GB / 7 天 / 留最新 10 个", () => {
    const config = resolveCleanConfig();
    assert.equal(config.quotaBytes, 5 * 1024 ** 3);
    assert.equal(config.keepDays, 7);
    assert.equal(config.keepLatest, 10);
  });

  it("读环境变量，0 表示不限配额", () => {
    process.env.VIDEO_MCP_OUTPUT_QUOTA_GB = "0";
    process.env.VIDEO_MCP_OUTPUT_KEEP_DAYS = "30";
    process.env.VIDEO_MCP_KEEP_LATEST = "3";
    const config = resolveCleanConfig();
    assert.equal(config.quotaBytes, 0);
    assert.equal(config.keepDays, 30);
    assert.equal(config.keepLatest, 3);
  });

  it("非法值回落默认，keepLatest 至少 1", () => {
    process.env.VIDEO_MCP_OUTPUT_QUOTA_GB = "abc";
    process.env.VIDEO_MCP_KEEP_LATEST = "0";
    const config = resolveCleanConfig();
    assert.equal(config.quotaBytes, 5 * 1024 ** 3);
    assert.equal(config.keepLatest, 1);
  });

  it("显式 overrides 优先于环境变量", () => {
    process.env.VIDEO_MCP_OUTPUT_KEEP_DAYS = "30";
    const config = resolveCleanConfig({ keepDays: 2 });
    assert.equal(config.keepDays, 2);
  });
});

describe("cleanOutputs", () => {
  let outputDir = "";
  let workDir = "";
  beforeEach(() => {
    outputDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-video-clean-out-"));
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-video-clean-work-"));
  });
  after(() => {
    for (const dir of [outputDir, workDir]) fs.rmSync(dir, { recursive: true, force: true });
  });

  const config = { quotaBytes: 5 * 1024 ** 3, keepDays: 7, keepLatest: 10 };

  it("超过保留天数的删掉，保护期内一个不动", () => {
    makeOutput(outputDir, 1);
    makeOutput(outputDir, 3);
    const old = makeOutput(outputDir, 10);
    const older = makeOutput(outputDir, 20);

    const result = cleanOutputs({ ...config, keepLatest: 1 }, { outputDir, workDir });
    assert.equal(result.dryRun, false);
    assert.equal(result.scanned, 4);
    assert.equal(result.deleted.length, 2);
    assert.deepEqual(
      result.deleted.map((d) => d.file).sort(),
      [old, older].sort(),
    );
    assert.match(result.deleted[0].reason, /超过保留期/);
    assert.equal(fs.existsSync(old), false);
    assert.equal(fs.existsSync(older), false);
    assert.equal(fs.readdirSync(outputDir).length, 2);
  });

  it("dry-run 只出清单，磁盘一个字节都不动", () => {
    makeOutput(outputDir, 1); // 最新的，受 keepLatest 保护
    const old = makeOutput(outputDir, 30);
    const result = cleanOutputs({ ...config, keepLatest: 1 }, { outputDir, workDir, dryRun: true });
    assert.equal(result.dryRun, true);
    assert.equal(result.deleted.length, 1);
    assert.equal(fs.existsSync(old), true);
  });

  it("最新 N 个永远不动，哪怕它很老", () => {
    const ancient = makeOutput(outputDir, 400);
    const older = makeOutput(outputDir, 300);
    const result = cleanOutputs({ ...config, keepLatest: 2 }, { outputDir, workDir });
    assert.equal(result.deleted.length, 0);
    assert.equal(fs.existsSync(ancient), true);
    assert.equal(fs.existsSync(older), true);
  });

  it("不是本服务命名的文件永不动（用户自己放进来的）", () => {
    for (const name of ["我的剪辑.mp4", "movie.mp4", "notes.txt", "cover.png"]) {
      const p = path.join(outputDir, name);
      fs.writeFileSync(p, Buffer.alloc(MB));
      fs.utimesSync(p, new Date(0), new Date(0));
    }
    const old = makeOutput(outputDir, 60);
    // keepLatest=1：保护的就是那个 60 天的文件？不，保护的是最新的；这里 4 个用户文件不算候选
    const result = cleanOutputs({ ...config, keepLatest: 1 }, { outputDir, workDir });
    assert.equal(result.skippedForeign, 4);
    for (const name of ["我的剪辑.mp4", "movie.mp4", "notes.txt", "cover.png"]) {
      assert.equal(fs.existsSync(path.join(outputDir, name)), true, `${name} 被误删`);
    }
    // keepLatest=1 的那个是本服务唯一产物，仍然保住
    assert.equal(fs.existsSync(old), true);
  });

  it("超出配额时从最老的开始删，直到落到配额以下", () => {
    const files = [1, 2, 3].map((i) => makeOutput(outputDir, i, 2 * MB));
    const result = cleanOutputs(
      { quotaBytes: 3 * MB, keepDays: 365, keepLatest: 1 },
      { outputDir, workDir },
    );
    assert.equal(result.deleted.length, 2);
    assert.match(result.deleted[0].reason, /超出配额/);
    assert.ok(result.keptBytes <= 3 * MB, `剩余 ${result.keptBytes} 应 ≤ 配额`);
    assert.equal(result.underQuota, true);
    // files[0] 最新（受保护），最老的两个被删
    assert.equal(fs.existsSync(files[0]), true);
    assert.equal(fs.existsSync(files[1]), false);
    assert.equal(fs.existsSync(files[2]), false);
  });

  it("配额为 0 表示不限，不删任何东西", () => {
    const files = [1, 2].map((i) => makeOutput(outputDir, i, 5 * MB));
    const result = cleanOutputs({ quotaBytes: 0, keepDays: 365, keepLatest: 1 }, { outputDir, workDir });
    assert.equal(result.deleted.length, 0);
    assert.equal(result.underQuota, true);
    assert.equal(fs.existsSync(files[0]), true);
  });

  it("顺手清掉残留的帧/分段目录，但保住 jobs 目录与刚建的目录", () => {
    const stale = path.join(workDir, "frames-abc");
    const fresh = path.join(workDir, "frames-now");
    const jobs = path.join(workDir, "jobs");
    fs.mkdirSync(stale, { recursive: true });
    fs.mkdirSync(fresh, { recursive: true });
    fs.mkdirSync(jobs, { recursive: true });
    const old = new Date(Date.now() - 30 * DAY);
    fs.utimesSync(stale, old, old);
    fs.utimesSync(jobs, old, old);

    const result = cleanOutputs(config, { outputDir, workDir });
    assert.deepEqual(result.removedWorkDirs, [stale]);
    assert.equal(fs.existsSync(stale), false);
    assert.equal(fs.existsSync(fresh), true);
    assert.equal(fs.existsSync(jobs), true);
  });

  it("空目录也能跑，不报错", () => {
    const result = cleanOutputs(config, { outputDir, workDir });
    assert.equal(result.scanned, 0);
    assert.equal(result.deleted.length, 0);
    assert.ok(formatCleanResult(result).includes("清理完成"));
  });
});

describe("formatCleanResult", () => {
  it("预演用不同措辞，且列出待删文件", () => {
    const text = formatCleanResult({
      outputDir: "E:\\ai\\renders",
      dryRun: true,
      scanned: 3,
      scannedBytes: 6 * MB,
      skippedForeign: 1,
      kept: 2,
      keptBytes: 3 * MB,
      deleted: [{ file: "E:\\ai\\renders\\a-1.mp4", size: 2 * MB, ageDays: 9, reason: "超过保留期 7 天" }],
      deletedBytes: 2 * MB,
      removedWorkDirs: [],
      quotaBytes: 5 * 1024 ** 3,
      underQuota: true,
    });
    assert.match(text, /清理预演/);
    assert.match(text, /a-1\.mp4/);
    assert.match(text, /9 天前/);
  });
});


