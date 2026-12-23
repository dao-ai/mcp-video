import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, describe, it } from "node:test";
import {
  compileRoute,
  formatIssues,
  getCompilationIssues,
  preflightPage,
} from "../src/next-mcp.js";

type Mode = "json" | "sse" | "not-mounted" | "needs-init";

interface FakeOptions {
  mode: Mode;
  /** compile_route 返回的 issues */
  issues?: Record<string, unknown>[];
  notFound?: boolean;
}

const servers: http.Server[] = [];

/** 起一个假的 `/_next/mcp`：按 Next.js 的真实形状回 JSON-RPC */
async function startFake(options: FakeOptions): Promise<{ origin: string; calls: string[] }> {
  const calls: string[] = [];
  let initialized = false;

  const server = http.createServer((req, res) => {
    if (!req.url?.startsWith("/_next/mcp")) {
      res.statusCode = 404;
      res.end("not found");
      return;
    }
    if (options.mode === "not-mounted") {
      // 未开 experimental.mcpServer 时 Next 就是这个表现
      res.statusCode = 404;
      res.end("Not Found");
      return;
    }

    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const message = JSON.parse(raw) as {
        id: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };

      const send = (payload: unknown) => {
        const body = JSON.stringify(payload);
        if (options.mode === "sse") {
          res.setHeader("content-type", "text/event-stream");
          res.end(`event: message\ndata: ${body}\n\n`);
        } else {
          res.setHeader("content-type", "application/json");
          res.end(body);
        }
      };

      if (message.method === "initialize") {
        initialized = true;
        send({
          jsonrpc: "2.0",
          id: message.id,
          result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "0" } },
        });
        return;
      }

      if (message.method === "tools/call") {
        const name = message.params?.name ?? "";
        calls.push(name);
        if (options.mode === "needs-init" && !initialized) {
          send({ jsonrpc: "2.0", id: message.id, error: { code: -32002, message: "Server not initialized" } });
          return;
        }
        if (name === "compile_route") {
          if (options.notFound) {
            send({
              jsonrpc: "2.0",
              id: message.id,
              result: {
                isError: true,
                content: [{ type: "text", text: JSON.stringify({ notFound: true, input: "/nope" }) }],
              },
            });
            return;
          }
          send({
            jsonrpc: "2.0",
            id: message.id,
            result: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({ routeSpecifier: "/render/demo", issues: options.issues ?? [] }),
                },
              ],
            },
          });
          return;
        }
        if (name === "get_compilation_issues") {
          send({
            jsonrpc: "2.0",
            id: message.id,
            result: { content: [{ type: "text", text: JSON.stringify({ issues: options.issues ?? [] }) }] },
          });
          return;
        }
        send({ jsonrpc: "2.0", id: message.id, result: { content: [] } });
      }
    });
  });

  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { origin: `http://127.0.0.1:${port}`, calls };
}

after(() => {
  for (const server of servers) server.close();
});

const errorIssue = {
  severity: "error",
  filePath: "app/render/demo/page.tsx",
  title: "Module not found: Can't resolve './missing'",
  source: {
    filePath: "app/render/demo/page.tsx",
    range: { start: { line: 3, column: 18 }, end: { line: 3, column: 30 } },
  },
  codeFrame: "  1 | import x from './missing'\n> 2 |            ^",
};

describe("Next.js MCP 客户端", () => {
  it("JSON 传输能拿到 compile_route 结果", async () => {
    const { origin } = await startFake({ mode: "json", issues: [errorIssue] });
    const result = await compileRoute(origin, { path: "/render/demo" });
    assert.equal(result.available, true);
    assert.equal(result.routeSpecifier, "/render/demo");
    assert.equal(result.issues.length, 1);
  });

  it("SSE 传输同样能解析出结果", async () => {
    const { origin } = await startFake({ mode: "sse", issues: [errorIssue] });
    const result = await compileRoute(origin, { path: "/render/demo" });
    assert.equal(result.available, true);
    assert.equal(result.issues[0]?.severity, "error");
  });

  it("服务端要求先 initialize 时自动补握手再重试", async () => {
    const { origin, calls } = await startFake({ mode: "needs-init", issues: [] });
    const result = await compileRoute(origin, { path: "/render/demo" });
    assert.equal(result.available, true);
    // 第一次 tools/call 被拒 + 重试一次，共两次
    assert.equal(calls.filter((name) => name === "compile_route").length, 2);
  });

  it("端点未挂载时给出可操作的原因，不抛异常", async () => {
    const { origin } = await startFake({ mode: "not-mounted" });
    const result = await compileRoute(origin, { path: "/render/demo" });
    assert.equal(result.available, false);
    assert.match(result.reason ?? "", /experimental\.mcpServer/);
  });

  it("全站检查能解析 issues 数组", async () => {
    const { origin } = await startFake({ mode: "json", issues: [errorIssue] });
    const result = await getCompilationIssues(origin);
    assert.equal(result.available, true);
    assert.equal(result.issues.length, 1);
  });
});

describe("preflightPage", () => {
  it("有 error 级问题时判为 issues 并给出阻断原因", async () => {
    const { origin } = await startFake({ mode: "json", issues: [errorIssue] });
    const result = await preflightPage(`${origin}/render/demo`);
    assert.equal(result.status, "issues");
    assert.equal(result.blocking.length, 1);
    assert.match(formatIssues(result.blocking).join("\n"), /page\.tsx:3:18/);
    assert.match(formatIssues(result.blocking).join("\n"), /Module not found/);
  });

  it("只有 warning 时不阻断", async () => {
    const { origin } = await startFake({
      mode: "json",
      issues: [{ ...errorIssue, severity: "warning" }],
    });
    const result = await preflightPage(`${origin}/render/demo`);
    assert.equal(result.status, "ok");
    assert.equal(result.warnings.length, 1);
    assert.equal(result.blocking.length, 0);
  });

  it("路由不存在时给出提示但不阻断", async () => {
    const { origin } = await startFake({ mode: "json", notFound: true });
    const result = await preflightPage(`${origin}/nope`);
    assert.equal(result.status, "ok");
    assert.equal(result.notFound, true);
    assert.match(result.notes.join("\n"), /404/);
  });

  it("端点不可用时降级为 skipped，绝不阻断渲染", async () => {
    const { origin } = await startFake({ mode: "not-mounted" });
    const result = await preflightPage(`${origin}/render/demo`);
    assert.equal(result.status, "skipped");
    assert.match(result.notes.join("\n"), /experimental\.mcpServer/);
  });

  it("本地文件与内联 HTML 直接跳过", async () => {
    const result = await preflightPage("file:///E:/ai/mcp-video/test/bench-scene.html");
    assert.equal(result.status, "skipped");
    assert.match(result.notes.join("\n"), /跳过预检/);
  });

  it("VIDEO_MCP_SKIP_PREFLIGHT=1 时整体关闭", async () => {
    const { origin } = await startFake({ mode: "json", issues: [errorIssue] });
    process.env.VIDEO_MCP_SKIP_PREFLIGHT = "1";
    const result = await preflightPage(`${origin}/render/demo`);
    delete process.env.VIDEO_MCP_SKIP_PREFLIGHT;
    assert.equal(result.status, "skipped");
  });
});
