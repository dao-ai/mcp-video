import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { Duplex } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ScenePreview } from "./scene-preview.js";

/**
 * 预览用的同源反向代理（子域名方案）。
 *
 * 预览壳与外部源页面不同源时，浏览器不允许父页读 iframe 内部，`window.__seek`
 * 根本访问不到，时间轴就成了摆设。这里给每个场景分配一个子域名：
 *
 *   预览壳  http://<id>.scene.localhost:<port>/__preview
 *   源页面  http://<id>.scene.localhost:<port>/render/demo     ← 原 path 原样转发
 *
 * 两者同源，且页面路径与原站完全一致（不再改写 HTML），因此 Next dev 的客户端
 * 路由能正常认路、hydration 正常启动。曾试过 `/scene/<id>/proxy/...` 子路径方案：
 * 静态页可用，但 Next dev 的客户端组件不挂载（路径被塞进前缀后路由认不出）。
 *
 * 安全边界：只代理**已登记场景的目标 origin**，路径不许跨 origin，子域名里的
 * 场景 UUID 本身就是能力凭证，所以不再额外要令牌。
 */

/** 场景子域名的后缀；`*.localhost` 由浏览器解析到 127.0.0.1 */
export const SCENE_HOST_SUFFIX = ".scene.localhost";

/** 预览壳在场景子域名上的路径 */
export const SCENE_PREVIEW_PATH = "/__preview";

export function sceneProxyEnabled(): boolean {
  return process.env.VIDEO_MCP_SCENE_PROXY !== "0";
}

/** 外部 http(s) 目标的可代理 origin；内联 / 本地文件 / 关闭代理时返回 undefined */
export function sceneProxyOrigin(targetUrl: string): string | undefined {
  if (!sceneProxyEnabled()) return undefined;
  if (!/^https?:\/\//i.test(targetUrl)) return undefined;
  try {
    return new URL(targetUrl).origin;
  } catch {
    return undefined;
  }
}

/** 场景子域名（不含端口） */
export function sceneHost(sceneId: string): string {
  return `${sceneId}${SCENE_HOST_SUFFIX}`;
}

/** 从 Host 头解析场景 id：`<id>.scene.localhost[:port]` */
export function sceneIdFromHost(hostHeader: string | undefined): string | undefined {
  if (!hostHeader) return undefined;
  const hostname = hostHeader.trim().toLowerCase().replace(/:\d+$/, "");
  if (!hostname.endsWith(SCENE_HOST_SUFFIX)) return undefined;
  const id = hostname.slice(0, -SCENE_HOST_SUFFIX.length);
  return /^[0-9a-f-]{36}$/i.test(id) ? id : undefined;
}

/** 外部场景在场景子域名上的 iframe 地址：原 path + query */
export function sceneProxyPath(targetUrl: string): string {
  const url = new URL(targetUrl);
  return (url.pathname || "/") + url.search;
}

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

export interface ProxySceneRequestOptions {
  scene: ScenePreview;
  /** 原始 path+query（保留转义，不做 decode） */
  rest: string;
  method: string;
  headers: IncomingMessage["headers"];
  res: ServerResponse;
  timeoutMs?: number;
}

/** 把请求转发到场景登记的 origin 并回写响应（HTML 与各类资源都原样透传） */
export async function proxySceneRequest(opts: ProxySceneRequestOptions): Promise<void> {
  const origin = sceneProxyOrigin(opts.scene.targetUrl);
  if (!origin) {
    sendJson(opts.res, 404, { error: "Scene is not proxyable" });
    return;
  }
  const target = buildTargetUrl(origin, opts.rest);
  if (!target) {
    sendJson(opts.res, 404, { error: "Invalid proxy path" });
    return;
  }

  const headers: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(opts.headers)) {
    const name = key.toLowerCase();
    if (value === undefined) continue;
    if (HOP_BY_HOP.has(name)) continue;
    // 不把本服务的令牌转发给源站点
    if (name === "authorization") continue;
    if (name === "host") continue;
    headers[name] = value;
  }
  // 源站点看到的是自己的 host / origin，dev server 的跨源与 Host 校验才不会拦
  headers["host"] = target.host;
  if (headers["origin"]) headers["origin"] = origin;
  if (headers["referer"]) headers["referer"] = origin + "/";

  const response = await requestTarget(target, opts.method, headers, opts.timeoutMs ?? 30000);
  if (!response) {
    sendJson(opts.res, 502, { error: "Proxy request failed" });
    return;
  }

  const outHeaders: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(response.headers)) {
    const name = key.toLowerCase();
    if (value === undefined) continue;
    if (HOP_BY_HOP.has(name)) continue;
    outHeaders[name] = value;
  }
  if (response.status >= 300 && response.status < 400 && response.headers.location) {
    outHeaders["location"] = rewriteLocation(
      String(response.headers.location),
      origin,
      opts.scene.id,
    );
  }

  opts.res.writeHead(response.status, outHeaders);
  opts.res.end(opts.method === "HEAD" ? undefined : response.body);
}

/**
 * WebSocket upgrade 转发（Next dev 的 HMR 走 ws）。
 *
 * 不转发它的话，`next dev` 页面里的客户端组件不会挂载——实测把 dev server 换一个
 * host 名直接访问（不经代理）也一样不挂载，说明 dev 的 hydration 依赖 HMR 握手。
 * 握手必须把 Host / Origin 改回源站，否则源站会拒。
 */
export function proxySceneUpgrade(opts: {
  scene: ScenePreview;
  rest: string;
  req: IncomingMessage;
  socket: Duplex;
  head?: Buffer;
}): void {
  const origin = sceneProxyOrigin(opts.scene.targetUrl);
  const target = origin ? buildTargetUrl(origin, opts.rest) : undefined;
  if (!origin || !target) {
    opts.socket.destroy();
    return;
  }
  const headers: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(opts.req.headers)) {
    if (value === undefined) continue;
    const name = key.toLowerCase();
    if (name === "authorization") continue;
    headers[name] = name === "host" ? target.host : value;
  }
  // 源站会校验 Origin，改回自己的 origin
  headers["origin"] = origin;

  let raw = `${opts.req.method ?? "GET"} ${target.pathname}${target.search} HTTP/1.1\r\n`;
  for (const [key, value] of Object.entries(headers)) {
    for (const item of Array.isArray(value) ? value : [value]) raw += `${key}: ${item}\r\n`;
  }
  raw += "\r\n";

  const port = Number(target.port || (target.protocol === "https:" ? 443 : 80));
  const upstream = net.connect(port, target.hostname, () => {
    upstream.write(raw);
    if (opts.head?.length) upstream.write(opts.head);
    upstream.pipe(opts.socket);
    opts.socket.pipe(upstream);
  });
  upstream.on("error", () => opts.socket.destroy());
  opts.socket.on("error", () => upstream.destroy());
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function buildTargetUrl(origin: string, rest: string): URL | undefined {
  try {
    const url = new URL(origin + (rest.startsWith("/") ? rest : `/${rest}`));
    if (url.origin !== origin) return undefined;
    return url;
  } catch {
    return undefined;
  }
}

/** 源站的绝对跳转要留在代理里：换回场景子域名上的相对路径 */
function rewriteLocation(location: string, origin: string, _sceneId: string): string {
  if (location.startsWith(origin)) return location.slice(origin.length) || "/";
  return location;
}

interface TargetResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

function requestTarget(
  target: URL,
  method: string,
  headers: http.OutgoingHttpHeaders,
  timeoutMs: number,
): Promise<TargetResponse | undefined> {
  const client = target.protocol === "https:" ? https : http;
  return new Promise((resolve) => {
    const req = client.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (target.protocol === "https:" ? 443 : 80),
        path: `${target.pathname}${target.search}`,
        method,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 502, headers: res.headers, body: Buffer.concat(chunks) });
        });
        res.on("error", () => resolve(undefined));
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error("proxy timeout")));
    req.on("error", () => resolve(undefined));
    req.end();
  });
}
