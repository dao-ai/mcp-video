import fs from "node:fs";
import path from "node:path";

/**
 * Next.js 开发服务器发现。
 *
 * 背景：`next dev` 会把 pid / 端口 / 地址写进 `<项目>/.next/dev/lock`。以前
 * mcp-video 只盲猜 `http://localhost:3000`，next 因端口占用换到 3001 时就渲染到空气上，
 * 报错还只说「连不上」。
 *
 * 这里只负责「读 lock + 判断进程是否还在」：mcp-video 不托管、也不启停用户的 dev server。
 */

export const DEFAULT_BASE_URL = "http://localhost:3000";

export interface DevLock {
  pid: number;
  port?: number;
  hostname?: string;
  appUrl?: string;
  startedAt?: number;
  lockPath: string;
}

export interface DevServerState {
  appDir?: string;
  lock?: DevLock;
  url: string;
  source: "env" | "lock" | "default";
  pidAlive?: boolean;
  note?: string;
}

function readLockFile(lockPath: string): DevLock | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(lockPath, "utf8")) as Partial<DevLock>;
    if (!raw || typeof raw.pid !== "number") return undefined;
    return {
      pid: raw.pid,
      ...(typeof raw.port === "number" ? { port: raw.port } : {}),
      ...(typeof raw.hostname === "string" ? { hostname: raw.hostname } : {}),
      ...(typeof raw.appUrl === "string" ? { appUrl: raw.appUrl } : {}),
      ...(typeof raw.startedAt === "number" ? { startedAt: raw.startedAt } : {}),
      lockPath,
    };
  } catch {
    return undefined;
  }
}

/** signal 0 只探测进程是否存在、不发送信号；Windows 同样支持 */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM：进程存在但属于他人，算活着；ESRCH 才是真没了
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/** 从 startDir 逐级向上找带 `.next/dev/lock` 的项目，并兼容 `<repo>/site` 这种子目录布局 */
export function findNextAppDir(startDir: string = process.cwd(), maxDepth = 8): string | undefined {
  const forced = process.env.VIDEO_MCP_NEXT_APP_DIR;
  if (forced) {
    const candidates = [forced, path.join(forced, "site")];
    for (const candidate of candidates) {
      if (fs.existsSync(path.join(candidate, ".next", "dev", "lock"))) return path.resolve(candidate);
    }
  }

  let dir = path.resolve(startDir);
  for (let depth = 0; depth < maxDepth; depth += 1) {
    if (fs.existsSync(path.join(dir, ".next", "dev", "lock"))) return dir;
    const nested = path.join(dir, "site");
    if (fs.existsSync(path.join(nested, ".next", "dev", "lock"))) return nested;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

export function lockToUrl(lock: DevLock): string | undefined {
  if (lock.appUrl) return lock.appUrl.replace(/\/+$/, "");
  if (lock.port === undefined) return undefined;
  // 绑定 0.0.0.0 / :: 时浏览器侧要连 localhost
  const host =
    !lock.hostname || lock.hostname === "0.0.0.0" || lock.hostname === "::"
      ? "localhost"
      : lock.hostname;
  return `http://${host}:${lock.port}`;
}

/**
 * 这次该渲染哪个地址。优先级：VIDEO_MCP_BASE_URL > 存活的 dev lock > 默认 3000。
 * 同步实现，供 resolveTarget 直接调用。
 */
export function discoverDevServer(startDir: string = process.cwd()): DevServerState {
  const envUrl = process.env.VIDEO_MCP_BASE_URL?.trim().replace(/\/+$/, "");
  const appDir = findNextAppDir(startDir);
  const lock = appDir ? readLockFile(path.join(appDir, ".next", "dev", "lock")) : undefined;
  const pidAlive = lock ? isPidAlive(lock.pid) : undefined;
  const lockUrl = lock && pidAlive ? lockToUrl(lock) : undefined;

  if (envUrl) {
    const note =
      lockUrl && lockUrl !== envUrl
        ? `检测到 ${appDir} 的 dev server 在 ${lockUrl} 运行（pid ${lock?.pid}），但 VIDEO_MCP_BASE_URL 显式指定了 ${envUrl}，以配置为准。`
        : undefined;
    return { appDir, lock, url: envUrl, source: "env", pidAlive, note };
  }

  if (lockUrl) return { appDir, lock, url: lockUrl, source: "lock", pidAlive };

  const note = lock && pidAlive === false
    ? `dev lock 是残留的（${lock.lockPath}，pid ${lock.pid} 已退出），按端口 ${lock.port ?? 3000} 尝试；next 若换了端口，请用 VIDEO_MCP_BASE_URL 指过去。`
    : undefined;
  return { appDir, lock, url: DEFAULT_BASE_URL, source: "default", pidAlive, note };
}

/** 轻量探测地址是否可访问，只看状态码 */
export async function probeUrl(
  url: string,
  timeoutMs = 5_000,
): Promise<{ ok: boolean; status?: number; error?: string; ms: number }> {
  const started = Date.now();
  try {
    const res = await fetch(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });
    // 读掉正文，否则连接不释放、进程退出会被吊住
    await res.arrayBuffer().catch(() => undefined);
    return { ok: res.ok, status: res.status, ms: Date.now() - started };
  } catch (err) {
    return {
      ok: false,
      ...(err instanceof Error ? { error: err.message } : { error: String(err) }),
      ms: Date.now() - started,
    };
  }
}
