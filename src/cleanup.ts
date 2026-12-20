import fs from "node:fs";
import path from "node:path";
import { resolveOutputDir, resolveWorkDir } from "./env.js";

/** 本服务产出的文件名都带 13 位毫秒时间戳（如 demo-1797731579698.mp4），
    靠这个把"我们生成的"和用户自己放进 renders 的文件区分开，绝不动后者。 */
const OURS = /-\d{10,14}\.(mp4|webm|mov|mkv|png|jpg|jpeg)$/i;

export interface CleanConfig {
  /** 超过这个大小就开始删最老的成片；0 表示不限 */
  quotaBytes: number;
  /** 多少天以内的文件一律不动 */
  keepDays: number;
  /** 无论多老，最新这么多个文件必须留着 */
  keepLatest: number;
}

export interface CleanItem {
  file: string;
  size: number;
  ageDays: number;
  reason: string;
}

export interface CleanResult {
  outputDir: string;
  workDir?: string;
  dryRun: boolean;
  scanned: number;
  scannedBytes: number;
  /** 因为不是本服务产物而跳过的文件数（用户手放的文件） */
  skippedForeign: number;
  kept: number;
  keptBytes: number;
  deleted: CleanItem[];
  deletedBytes: number;
  /** 清掉的残留临时目录（帧序列 / 分段 / 字幕） */
  removedWorkDirs: string[];
  quotaBytes: number;
  underQuota: boolean;
}

/** 从环境变量读清理策略，默认：5 GB 配额、7 天保留、保底留最新 10 个 */
export function resolveCleanConfig(overrides?: Partial<CleanConfig>): CleanConfig {
  const num = (v: string | undefined, fallback: number) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };
  const quotaGb = num(process.env.VIDEO_MCP_OUTPUT_QUOTA_GB, 5);
  return {
    quotaBytes: Math.round(quotaGb * 1024 ** 3),
    keepDays: num(process.env.VIDEO_MCP_OUTPUT_KEEP_DAYS, 7),
    keepLatest: Math.max(1, Math.round(num(process.env.VIDEO_MCP_KEEP_LATEST, 10))),
    ...overrides,
  };
}

const sizeText = (bytes: number) => {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
};

/**
 * 清理输出目录：先按"超过保留天数"删，再按"超出配额"从最老的开始删。
 * 两道保险：最新的 keepLatest 个永不动、不是本服务命名的文件永不动。
 */
export async function cleanOutputs(
  config: CleanConfig,
  opts: { dryRun?: boolean; outputDir?: string; workDir?: string } = {},
): Promise<CleanResult> {
  const outputDir = opts.outputDir ?? resolveOutputDir();
  const dryRun = Boolean(opts.dryRun);
  const now = Date.now();

  const result: CleanResult = {
    outputDir,
    dryRun,
    scanned: 0,
    scannedBytes: 0,
    skippedForeign: 0,
    kept: 0,
    keptBytes: 0,
    deleted: [],
    deletedBytes: 0,
    removedWorkDirs: [],
    quotaBytes: config.quotaBytes,
    underQuota: true,
  };

  const entries = fs.readdirSync(outputDir, { withFileTypes: true });
  const ours: { file: string; size: number; mtimeMs: number; ageDays: number }[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!OURS.test(entry.name)) {
      result.skippedForeign += 1;
      continue;
    }
    const full = path.join(outputDir, entry.name);
    const stat = fs.statSync(full, { throwIfNoEntry: false });
    if (!stat) continue;
    result.scanned += 1;
    result.scannedBytes += stat.size;
    ours.push({
      file: full,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ageDays: Math.round(((now - stat.mtimeMs) / 86400000) * 10) / 10,
    });
  }

  // 新的在前
  ours.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const protectedOnes = ours.slice(0, config.keepLatest);
  let candidates = ours.slice(config.keepLatest);

  const remove = (item: (typeof ours)[number], reason: string) => {
    result.deleted.push({ file: item.file, size: item.size, ageDays: item.ageDays, reason });
    result.deletedBytes += item.size;
    candidates = candidates.filter((c) => c.file !== item.file);
  };

  // 第一刀：太老
  for (const item of [...candidates]) {
    if (item.ageDays >= config.keepDays) remove(item, `超过保留期 ${config.keepDays} 天`);
  }

  // 第二刀：超配额，从最老的删
  let remainingBytes =
    protectedOnes.reduce((sum, i) => sum + i.size, 0) +
    candidates.reduce((sum, i) => sum + i.size, 0);
  if (config.quotaBytes > 0 && remainingBytes > config.quotaBytes) {
    const oldestFirst = [...candidates].sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const item of oldestFirst) {
      if (remainingBytes <= config.quotaBytes) break;
      remove(item, `超出配额 ${sizeText(config.quotaBytes)}`);
      remainingBytes -= item.size;
    }
  }

  result.kept = protectedOnes.length + candidates.length;
  result.keptBytes = remainingBytes;
  result.underQuota = config.quotaBytes === 0 || remainingBytes <= config.quotaBytes;

  if (!dryRun) {
    for (const item of result.deleted) {
      try {
        fs.rmSync(item.file, { force: true });
      } catch {
        /* 文件被占用就跳过，下次再清 */
      }
    }
  }

  // 顺手收掉崩溃残留的帧/分段目录（按同样天数判断，别误删正在跑的）
  const workDir = opts.workDir ?? (() => {
    try {
      return resolveWorkDir();
    } catch {
      return undefined;
    }
  })();
  if (workDir && fs.existsSync(workDir)) {
    result.workDir = workDir;
    for (const entry of fs.readdirSync(workDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === "jobs") continue;
      const full = path.join(workDir, entry.name);
      const stat = fs.statSync(full, { throwIfNoEntry: false });
      if (!stat) continue;
      if ((now - stat.mtimeMs) / 86400000 < config.keepDays) continue;
      result.removedWorkDirs.push(full);
      if (!dryRun) {
        try {
          fs.rmSync(full, { recursive: true, force: true });
        } catch {
          /* 被占用就算了 */
        }
      }
    }
  }

  return result;
}

/** 人读版报告 */
export function formatCleanResult(r: CleanResult): string {
  const head = r.dryRun ? "🧹 清理预演（没有真的删）" : "🧹 清理完成";
  const lines = [
    `${head} · ${r.outputDir}`,
    `扫描 ${r.scanned} 个本服务产物，共 ${sizeText(r.scannedBytes)}；跳过 ${r.skippedForeign} 个非本服务文件`,
    `删除 ${r.deleted.length} 个，释放 ${sizeText(r.deletedBytes)}；保留 ${r.kept} 个 / ${sizeText(r.keptBytes)}` +
      (r.quotaBytes > 0 ? `（配额 ${sizeText(r.quotaBytes)}）` : "（未设配额）"),
  ];
  for (const item of r.deleted.slice(0, 10)) {
    lines.push(`  - ${path.basename(item.file)} · ${sizeText(item.size)} · ${item.ageDays} 天前 · ${item.reason}`);
  }
  if (r.deleted.length > 10) lines.push(`  …还有 ${r.deleted.length - 10} 个`);
  if (r.removedWorkDirs.length > 0) {
    lines.push(
      `${r.dryRun ? "将清理" : "清理"}残留临时目录 ${r.removedWorkDirs.length} 个：${
        r.removedWorkDirs.map((d) => path.basename(d)).slice(0, 5).join("、")
      }${r.removedWorkDirs.length > 5 ? " …" : ""}`,
    );
  }
  if (!r.underQuota) {
    lines.push("⚠️ 仍然超出配额：最新的一批文件受保护，只能靠删更大更老的产物或调大配额");
  }
  return lines.join("\n");
}

