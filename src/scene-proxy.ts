import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { Duplex } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ScenePreview } from "./scene-preview.js";

/**
 * 预览用的同源反向代理。
 *
 * 预览壳（`/scene/<id>`）和外部源页面（比如 `http://localhost:3100` 的 Next dev
 * server）不同源时，浏览器不允许父页读 iframe 内部，`window.__seek` 根本访问不到，
 * 时间轴就成了摆设。这里把源页面经本服务同源转发：
 *
 *   iframe src = /scene/<id>/proxy/<原路径>?<query>
 *
 * 同源之后 `contentWindow.__seek` 可以直接调用。代价是 HTML 里的根相对地址、以及
 * 运行时 fetch/XHR 拼的地址都要改写回代理前缀，见 `rewriteSceneProxyHtml`。
 *
 * 安全边界：只代理**已登记场景的目标 origin**，路径不许跨 origin，所以不是开放代理。
 */

export function sceneProxyEnabled(): boolean {
  return process.env.VIDEO_MCP_SCENE_PROXY !== "0";
}

export function sceneProxyPrefix(sceneId: string): string {
  return `/scene/${sceneId}/proxy`;
}

/** 外部 http(s) 目标的可代理 origin；内联 / 本地文件 / 关闭代理时返回 undefined */
export function sceneProxyOrigin(targetUrl: string): string | undefined {
  if (!sceneProxyEnabled()) return undefined;
  if (!/^https?:\/\//i.test(targetUrl)) return undefined;
  try {
    const url = new URL(targetUrl);
    return url.origin;
  } catch {
    return undefined;
  }
}

/** 外部场景的 iframe 实际加载地址（同源代理路径，保留原 path 与 query） */
export function sceneProxyFrameSrc(scene: ScenePreview): string | undefined {
  const origin = sceneProxyOrigin(scene.targetUrl);
  if (!origin) return undefined;
  const url = new URL(scene.targetUrl);
  return sceneProxyPrefix(scene.id) + (url.pathname || "/") + url.search;
}

/** 把 `/scene/<id>/proxy/...` 拆成场景 id 与待转发的 path+query */
export function parseSceneProxyPath(
  pathname: string,
): { sceneId: string; rest: string } | undefined {
  const m = /^\/scene\/([A-Za-z0-9_-]+)\/proxy(\/.*)?$/.exec(pathname);
  if (!m) return undefined;
  return { sceneId: m[1], rest: m[2] ?? "/" };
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
  /** `/scene/<id>/proxy` 之后的原始 path+query（未经 decode，保留转义） */
  rest: string;
  method: string;
  headers: IncomingMessage["headers"];
  res: ServerResponse;
  timeoutMs?: number;
}

/**
 * 把请求转发到场景登记的 origin 并回写响应。
 * HTML 文档会做地址改写并注入运行时 hook，其他资源原样透传。
 */
export async function proxySceneRequest(opts: ProxySceneRequestOptions): Promise<void> {
  const origin = sceneProxyOrigin(opts.scene.targetUrl);
  if (!origin) {
    sendJson(opts.res, 404, { error: "Scene is not proxyable" });
    return;
  }
  const target = buildTargetUrl(origin, opts.rest);
  if (!target) {
    sendJson(opts.res, 400, { error: "Invalid proxy path" });
    return;
  }

  const isText = opts.method === "GET";
  const headers: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(opts.headers)) {
    const name = key.toLowerCase();
    if (value === undefined) continue;
    if (HOP_BY_HOP.has(name)) continue;
    // 不把本服务的令牌转发给源站点
    if (name === "authorization") continue;
    if (name === "host") continue;
    if (name === "accept-encoding") continue;
    headers[name] = value;
  }
  // 让源站点看到自己的 host / referer，dev server 的跨源拦截才不会拦我们
  headers["host"] = target.host;
  if (headers["origin"]) headers["origin"] = origin;
  if (headers["referer"]) headers["referer"] = origin + "/";
  // 不要求压缩，HTML 才能就地改写
  headers["accept-encoding"] = "identity";

  const response = await requestTarget(target, opts.method, headers, opts.timeoutMs ?? 20000);
  if (!response) {
    sendJson(opts.res, 502, { error: "Proxy request failed" });
    return;
  }
  if (response.status >= 300 && response.status < 400 && response.headers.location) {
    const location = rewriteLocation(response.headers.location, origin, opts.scene.id);
    const outHeaders: http.OutgoingHttpHeaders = { location };
    opts.res.writeHead(response.status, outHeaders);
    opts.res.end();
    return;
  }

  const outHeaders: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(response.headers)) {
    const name = key.toLowerCase();
    if (value === undefined) continue;
    if (HOP_BY_HOP.has(name)) continue;
    if (name === "content-length" || name === "content-encoding") continue;
    outHeaders[name] = value;
  }
  outHeaders["cache-control"] = "no-store";

  const contentType = String(response.headers["content-type"] ?? "");
  if (isText && contentType.toLowerCase().includes("text/html")) {
    const html = rewriteSceneProxyHtml(response.body.toString("utf8"), opts.scene.id, origin);
    const buf = Buffer.from(html, "utf8");
    outHeaders["content-type"] = contentType || "text/html; charset=utf-8";
    outHeaders["content-length"] = String(buf.byteLength);
    opts.res.writeHead(response.status, outHeaders);
    opts.res.end(buf);
    return;
  }

  outHeaders["content-length"] = String(response.body.byteLength);
  opts.res.writeHead(response.status, outHeaders);
  opts.res.end(opts.method === "HEAD" ? undefined : response.body);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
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

function buildTargetUrl(origin: string, rest: string): URL | undefined {
  try {
    const url = new URL(origin + (rest.startsWith("/") ? rest : `/${rest}`));
    if (url.origin !== origin) return undefined;
    return url;
  } catch {
    return undefined;
  }
}

function rewriteLocation(location: string, origin: string, sceneId: string): string {
  const prefix = sceneProxyPrefix(sceneId);
  if (location.startsWith(origin)) return prefix + location.slice(origin.length);
  if (location.startsWith("/") && !location.startsWith("//")) return prefix + location;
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

const RUNTIME_HOOK_FLAG = "__mcpVideoProxied";

/**
 * 改写源页面 HTML：
 * 1. 绝对地址（带 origin）换成代理前缀
 * 2. 根相对属性 / CSS url() 换成代理前缀
 * 3. Next 内联 flight 数据里的 chunk 路径换成代理前缀
 * 4. 注入运行时 hook，兜住 fetch / XHR 拼出来的地址
 */
export function rewriteSceneProxyHtml(html: string, sceneId: string, origin: string): string {
  const prefix = sceneProxyPrefix(sceneId);
  let out = html;
  // 先处理根相对地址，再处理带 origin 的绝对地址：反过来会把刚加的前缀二次改写
  out = out.replace(
    /(\s(?:src|href|action|poster|data-src|data-href)\s*=\s*["'])\/(?!\/)/gi,
    `$1${prefix}/`,
  );
  out = out.replace(/url\((["']?)\/(?!\/)/g, `url($1${prefix}/`);
  out = out.replace(/(["'\\])\/_next\//g, `$1${prefix}/_next/`);
  out = out.split(`${origin}/`).join(`${prefix}/`);

  const hook = runtimeHookEnabled() ? `<script>${runtimeHook(prefix, origin)}</script>` : "";
  if (hook) {
    if (/<head[^>]*>/i.test(out)) {
      out = out.replace(/<head[^>]*>/i, (m) => m + hook);
    } else if (/<html[^>]*>/i.test(out)) {
      out = out.replace(/<html[^>]*>/i, (m) => m + hook);
    } else {
      out = hook + out;
    }
  }
  return out;
}

/** 关掉运行时 hook 的开关：个别页面自己拼地址时 hook 反而添乱，用它可以对比排查 */
function runtimeHookEnabled(): boolean {
  return process.env.VIDEO_MCP_SCENE_PROXY_HOOK !== "0";
}

function runtimeHook(prefix: string, origin: string): string {
  // 纯 ES5，避免在旧内核里语法报错；只在页面自己拼地址时兜底
  return `(function(){
  if (window.${RUNTIME_HOOK_FLAG}) return;
  window.${RUNTIME_HOOK_FLAG} = true;
  var P = ${JSON.stringify(prefix)}, O = ${JSON.stringify(origin)};
  function fix(u) {
    if (typeof u !== "string" || !u) return u;
    if (u.indexOf(O) === 0) return P + u.slice(O.length);
    if (u.charAt(0) === "/" && u.charAt(1) !== "/" && u.indexOf(P + "/") !== 0) return P + u;
    return u;
  }
  var origFetch = window.fetch;
  if (origFetch) {
    window.fetch = function (input, init) {
      try {
        if (typeof input === "string") input = fix(input);
        else if (input && typeof input.url === "string") {
          var fixed = fix(input.url);
          if (fixed !== input.url) input = new Request(fixed, input);
        }
      } catch (e) {}
      return origFetch.call(window, input, init);
    };
  }
  var origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    try { arguments[1] = fix(url); } catch (e) {}
    return origOpen.apply(this, arguments);
  };
  // Next dev 的 HMR 走 WebSocket，不带代理前缀就连不上，客户端组件不会挂载
  var OrigWS = window.WebSocket;
  if (OrigWS) {
    var PatchedWS = function (url, protocols) {
      var fixed = url;
      try {
        var u = new URL(String(url), location.href);
        if (u.host === location.host) fixed = (u.protocol === "wss:" ? "wss:" : "ws:") + "//" + u.host + fix(u.pathname) + u.search;
      } catch (e) {}
      return protocols === undefined ? new OrigWS(fixed) : new OrigWS(fixed, protocols);
    };
    PatchedWS.prototype = OrigWS.prototype;
    PatchedWS.CONNECTING = OrigWS.CONNECTING;
    PatchedWS.OPEN = OrigWS.OPEN;
    PatchedWS.CLOSING = OrigWS.CLOSING;
    PatchedWS.CLOSED = OrigWS.CLOSED;
    window.WebSocket = PatchedWS;
  }
})();`;
}
