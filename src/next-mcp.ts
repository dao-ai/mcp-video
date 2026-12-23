/**
 * Next.js 开发服务器的 MCP 端点客户端（`/_next/mcp`）。
 *
 * 用途：正式采集帧之前，先问 dev server「这条路由能不能编译」，避免起了浏览器、
 * 采了半截帧才发现模块找不到。Next.js 把这件事拆成两个工具：
 *   - `compile_route`：按路由或 URL path 即时编译，返回该路由自己的 issues（最准）；
 *   - `get_compilation_issues`：扫全部路由的模块图，不需要浏览器会话。
 *
 * 该端点只在 `next.config` 打开 `experimental.mcpServer` 时挂载，
 * 老版本/未开启时返回 404 —— 这里一律降级为「不可用」，绝不影响正常渲染。
 */

const MCP_PATH = "/_next/mcp";
const PROTOCOL_VERSION = "2025-06-18";

export class McpUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpUnavailableError";
  }
}

export interface CompilationIssue {
  severity?: string;
  filePath?: string;
  title?: string;
  description?: string;
  detail?: string;
  source?: {
    filePath?: string;
    range?: { start?: { line?: number; column?: number }; end?: { line?: number; column?: number } };
  };
  codeFrame?: string;
}

export interface McpToolResult {
  available: boolean;
  /** 不可用时的原因（HTTP 状态、协议错误等），可直接展示给用户 */
  reason?: string;
  /** 工具返回的文本（通常是 JSON 字符串） */
  text?: string;
  isError?: boolean;
}

interface RpcMessage {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string };
}

let nextId = 1;

/** SSE 响应里把 `data:` 行拼成 JSON-RPC 消息，取 id 匹配的那条 */
function parseSsePayload(raw: string, id: number): RpcMessage | undefined {
  for (const block of raw.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n")
      .trim();
    if (!data) continue;
    try {
      const parsed = JSON.parse(data) as RpcMessage;
      if (parsed.id === id) return parsed;
    } catch {
      /* 非法 JSON 的行直接跳过，后面还有别的消息 */
    }
  }
  return undefined;
}

async function postRpc(origin: string, body: Record<string, unknown>, timeoutMs: number): Promise<RpcMessage> {
  const res = await fetch(`${origin}${MCP_PATH}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (res.status === 404 || res.status === 405) {
    await res.arrayBuffer().catch(() => undefined);
    throw new McpUnavailableError(
      `Next.js 没有挂载 ${MCP_PATH}（HTTP ${res.status}）：需要在 next.config 打开 experimental.mcpServer。`,
    );
  }

  const contentType = res.headers.get("content-type") ?? "";
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`${MCP_PATH} 返回 HTTP ${res.status}：${text.slice(0, 200)}`);
  }

  const id = Number(body.id);
  const message = contentType.includes("text/event-stream")
    ? parseSsePayload(text, id)
    : (() => {
        try {
          return JSON.parse(text) as RpcMessage;
        } catch {
          return undefined;
        }
      })();

  if (!message) throw new Error(`${MCP_PATH} 返回了无法解析的响应：${text.slice(0, 200)}`);
  if (message.error) {
    throw new Error(`MCP 协议错误 ${message.error.code ?? ""}：${message.error.message ?? "未知错误"}`.trim());
  }
  return message;
}

async function initialize(origin: string, timeoutMs: number): Promise<void> {
  await postRpc(
    origin,
    {
      jsonrpc: "2.0",
      id: nextId++,
      method: "initialize",
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "mcp-video-preflight", version: "1" },
      },
    },
    timeoutMs,
  );
}

/**
 * 调一个 Next.js MCP 工具。端点不是无状态严格模式，所以先直连 tools/call；
 * 若服务端要求会话（报 not initialized），补一次 initialize 再重试。
 */
export async function callNextMcpTool(
  origin: string,
  name: string,
  args: Record<string, unknown> = {},
  timeoutMs = 8_000,
): Promise<McpToolResult> {
  const call = async (): Promise<RpcMessage> =>
    postRpc(
      origin,
      { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } },
      timeoutMs,
    );

  let message: RpcMessage;
  try {
    message = await call();
  } catch (err) {
    if (err instanceof McpUnavailableError) {
      return { available: false, reason: err.message };
    }
    const text = err instanceof Error ? err.message : String(err);
    if (!/initializ|session/i.test(text)) return { available: false, reason: text };
    try {
      await initialize(origin, timeoutMs);
      message = await call();
    } catch (retryErr) {
      return {
        available: false,
        reason: retryErr instanceof Error ? retryErr.message : String(retryErr),
      };
    }
  }

  const result = message.result as
    | { content?: { type?: string; text?: string }[]; isError?: boolean }
    | undefined;
  const text = (result?.content ?? [])
    .filter((item) => item?.type === "text" && typeof item.text === "string")
    .map((item) => item.text as string)
    .join("\n");
  return { available: true, text, ...(result?.isError ? { isError: true } : {}) };
}

function parseIssues(text: string | undefined): CompilationIssue[] {
  if (!text) return [];
  try {
    const data = JSON.parse(text) as { issues?: CompilationIssue[] };
    return Array.isArray(data.issues) ? data.issues : [];
  } catch {
    return [];
  }
}

export interface RouteCompileResult {
  available: boolean;
  reason?: string;
  issues: CompilationIssue[];
  routeSpecifier?: string;
  /** 路由表里没有这条路由（不是编译错误，属于参数问题） */
  notFound?: boolean;
  error?: string;
}

/** 编译单条路由并取回它自己的编译问题（最精准），path 与 routeSpecifier 二选一 */
export async function compileRoute(
  origin: string,
  target: { path?: string; routeSpecifier?: string },
  timeoutMs = 20_000,
): Promise<RouteCompileResult> {
  const result = await callNextMcpTool(origin, "compile_route", target, timeoutMs);
  if (!result.available) return { available: false, issues: [], ...(result.reason ? { reason: result.reason } : {}) };

  let payload: {
    routeSpecifier?: string;
    issues?: CompilationIssue[];
    notFound?: boolean;
    error?: string;
  } = {};
  try {
    payload = JSON.parse(result.text ?? "{}") as typeof payload;
  } catch {
    /* 返回非 JSON 时按空结果处理，不阻断渲染 */
  }
  return {
    available: true,
    issues: Array.isArray(payload.issues) ? payload.issues : [],
    ...(payload.routeSpecifier ? { routeSpecifier: payload.routeSpecifier } : {}),
    ...(payload.notFound ? { notFound: true } : {}),
    ...(payload.error ? { error: payload.error } : {}),
  };
}

/** 全站编译检查（不需要浏览器），作为 compile_route 不可用时的兜底 */
export async function getCompilationIssues(
  origin: string,
  timeoutMs = 20_000,
): Promise<{ available: boolean; reason?: string; issues: CompilationIssue[] }> {
  const result = await callNextMcpTool(origin, "get_compilation_issues", {}, timeoutMs);
  if (!result.available) return { available: false, issues: [], ...(result.reason ? { reason: result.reason } : {}) };
  return { available: true, issues: parseIssues(result.text) };
}

export type PreflightStatus = "ok" | "issues" | "skipped";

export interface PreflightResult {
  status: PreflightStatus;
  route?: string;
  blocking: CompilationIssue[];
  warnings: CompilationIssue[];
  /** 给用户/agent 看的说明行，逐条都值得输出 */
  notes: string[];
  /** compile_route 认为路由不存在 */
  notFound?: boolean;
}

function isBlocking(issue: CompilationIssue): boolean {
  const severity = (issue.severity ?? "error").toLowerCase();
  return severity !== "warning" && severity !== "info";
}

function issueLocation(issue: CompilationIssue): string {
  const file = issue.source?.filePath ?? issue.filePath;
  const start = issue.source?.range?.start;
  if (!file) return "";
  return start?.line ? `${file}:${start.line}${start.column ? `:${start.column}` : ""}` : file;
}

/** 把 issues 压成几行可读文本：位置 + 标题 + 代码帧首行 */
export function formatIssues(issues: CompilationIssue[], limit = 5): string[] {
  const lines: string[] = [];
  for (const issue of issues.slice(0, limit)) {
    const location = issueLocation(issue);
    const title = issue.title ?? issue.description ?? issue.detail ?? "未命名的编译问题";
    lines.push(location ? `- ${location}\n  ${title}` : `- ${title}`);
    const frame = issue.codeFrame
      ?.split(/\r?\n/)
      .filter((line) => line.trim().length > 0)
      .slice(0, 2)
      .map((line) => `    ${line.trim()}`)
      .join("\n");
    if (frame) lines.push(frame);
  }
  if (issues.length > limit) lines.push(`- …另有 ${issues.length - limit} 条同类问题`);
  return lines;
}

/**
 * 渲染前的编译预检。设计原则：
 * 1. 只对 http(s) 页面做，本地 file:// 直接跳过；
 * 2. 端点不可用（未开 experimental.mcpServer、老版本、网络抖动）一律 skipped，永不阻断；
 * 3. 只有真正阻断的错误才 issues，warning 只提示。
 * 4. 可用 VIDEO_MCP_SKIP_PREFLIGHT=1 整体关掉。
 */
export async function preflightPage(
  url: string,
  opts: { timeoutMs?: number } = {},
): Promise<PreflightResult> {
  const notes: string[] = [];
  if (process.env.VIDEO_MCP_SKIP_PREFLIGHT === "1") {
    return { status: "skipped", blocking: [], warnings: [], notes: ["已用 VIDEO_MCP_SKIP_PREFLIGHT=1 关闭编译预检。"] };
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { status: "skipped", blocking: [], warnings: [], notes: ["页面地址不是合法 URL，跳过编译预检。"] };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { status: "skipped", blocking: [], warnings: [], notes: ["本地文件/内联 HTML 不经过 Next.js 编译，跳过预检。"] };
  }

  const origin = parsed.origin;
  const routePath = `${parsed.pathname}${parsed.search}`;
  const timeoutMs = opts.timeoutMs ?? 20_000;

  const compiled = await compileRoute(origin, { path: routePath }, timeoutMs);
  if (!compiled.available) {
    // 兜底：换成全站扫描。仍然不可用就静默跳过，把原因留在 notes 里备查。
    const fallback = await getCompilationIssues(origin, timeoutMs);
    if (!fallback.available) {
      return {
        status: "skipped",
        blocking: [],
        warnings: [],
        notes: [`编译预检不可用（${compiled.reason ?? fallback.reason ?? "未知原因"}），已跳过；需要时在 next.config 打开 experimental.mcpServer。`],
      };
    }
    const blocking = fallback.issues.filter(isBlocking);
    const warnings = fallback.issues.filter((issue) => !isBlocking(issue));
    return {
      status: blocking.length > 0 ? "issues" : "ok",
      route: routePath,
      blocking,
      warnings,
      notes: ["compile_route 不可用，已改用全站 get_compilation_issues 检查。"],
    };
  }

  const blocking = compiled.issues.filter(isBlocking);
  const warnings = compiled.issues.filter((issue) => !isBlocking(issue));
  if (compiled.notFound) {
    notes.push(`dev server 路由表里没有 ${routePath}，渲染会得到 404，请确认 page 参数。`);
  }
  if (compiled.error) notes.push(`compile_route 报错：${compiled.error}`);
  if (compiled.routeSpecifier) notes.push(`已编译路由 ${compiled.routeSpecifier}（${blocking.length} 个错误 / ${warnings.length} 个警告）。`);

  return {
    status: blocking.length > 0 ? "issues" : "ok",
    route: compiled.routeSpecifier ?? routePath,
    blocking,
    warnings,
    notes,
    ...(compiled.notFound ? { notFound: true } : {}),
  };
}
