import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, it } from "node:test";
import { startHttpServer, type HttpServerHandle } from "../src/index.js";
import { registerScenePreview } from "../src/scene-preview.js";

const TOKEN = "http-layer-test-token-1234";
const SCENE_PATH = "/render/demo";

let server: HttpServerHandle;
let upstream: http.Server;
let upstreamPort = 0;
let sceneId = "";
const seen: { host?: string; authorization?: string; referer?: string; origin?: string; url?: string }[] = [];

/** Node 的 DNS 解析不了 *.localhost（只有浏览器会），测试统一连 127.0.0.1 并手塞 Host 头 */
function request(
  rawPath: string,
  opts: { host?: string; method?: string; headers?: http.OutgoingHttpHeaders } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: server.port,
        path: rawPath,
        method: opts.method ?? "GET",
        headers: { ...opts.headers, ...(opts.host ? { host: opts.host } : {}) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

before(async () => {
  upstream = http.createServer((req, res) => {
    seen.push({
      host: req.headers.host,
      authorization: req.headers.authorization,
      referer: req.headers.referer,
      origin: req.headers.origin,
      url: req.url,
    });
    if (req.url?.startsWith("/loop")) {
      res.writeHead(302, { location: `http://127.0.0.1:${upstreamPort}/render/demo` });
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<h1>upstream ${req.url}</h1>`);
  });
  upstreamPort = await new Promise<number>((resolve) => {
    upstream.listen(0, "127.0.0.1", () => {
      const address = upstream.address();
      resolve(typeof address === "object" && address ? address.port : 0);
    });
  });

  const scene = registerScenePreview({
    targetUrl: `http://127.0.0.1:${upstreamPort}${SCENE_PATH}`,
    servedInline: false,
    width: 1080,
    height: 1920,
    durationSec: 4,
    fps: 30,
    startOffsetSec: 0,
  });
  sceneId = scene.id;

  server = await startHttpServer({
    host: "127.0.0.1",
    port: 0,
    token: TOKEN,
    allowedHosts: [],
    allowedOrigins: [],
    rateLimitMax: 1000,
    rateLimitWindowMs: 60_000,
    installSignalHandlers: false,
  });
});

after(async () => {
  await server?.close();
  upstream?.closeAllConnections();
  await new Promise<void>((resolve) => upstream?.close(() => resolve()) ?? resolve());
});

describe("场景预览的 HTTP 路由", () => {
  it("外部场景打开 /scene/<id> 302 到场景子域名", async () => {
    const res = await request(`/scene/${sceneId}?token=${TOKEN}`);
    assert.equal(res.status, 302);
    assert.equal(
      res.headers.location,
      `http://${sceneId}.scene.localhost:${server.port}/__preview?token=${TOKEN}`,
    );
  });

  it("场景子域名上的预览壳需要令牌，且只能用 GET", async () => {
    const host = `${sceneId}.scene.localhost:${server.port}`;
    assert.equal((await request("/__preview", { host })).status, 401);
    assert.equal(
      (await request("/__preview", { host, headers: { authorization: "Bearer wrong-token-000000" } }))
        .status,
      401,
    );

    const ok = await request(`/__preview?token=${TOKEN}`, { host });
    assert.equal(ok.status, 200);
    assert.match(ok.body, /<iframe id="frame"[^>]+src="\/render\/demo"/);

    const posted = await request("/__preview", {
      host,
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(posted.status, 405);
  });

  it("未知 / 未登记的场景子域名 404", async () => {
    const unknown = await request(`/__preview?token=${TOKEN}`, {
      host: `00000000-0000-0000-0000-000000000000.scene.localhost:${server.port}`,
    });
    assert.equal(unknown.status, 404);
    // 不是场景子域名的普通 Host 照旧走常规路由，不会被代理
    assert.equal((await request(`/__preview?token=${TOKEN}`)).status, 404);
  });

  it("其余路径原样透传给源站，且不泄漏令牌", async () => {
    const host = `${sceneId}.scene.localhost:${server.port}`;
    seen.length = 0;
    const res = await request(`${SCENE_PATH}?x=1`, {
      host,
      headers: { authorization: `Bearer ${TOKEN}`, referer: `http://${host}/__preview` },
    });

    assert.equal(res.status, 200);
    assert.equal(res.body, `<h1>upstream ${SCENE_PATH}?x=1</h1>`);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.host, `127.0.0.1:${upstreamPort}`);
    assert.equal(seen[0]?.authorization, undefined);
    assert.equal(seen[0]?.referer, `http://127.0.0.1:${upstreamPort}/`);
    assert.equal(seen[0]?.url, `${SCENE_PATH}?x=1`);
  });

  it("源站指向自己的跳转改写为子域名上的相对地址", async () => {
    const host = `${sceneId}.scene.localhost:${server.port}`;
    const res = await request("/loop", { host });
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, SCENE_PATH);
  });

  it("主域名路由不受影响（/health 正常，/mcp 仍要令牌）", async () => {
    const health = await request("/health");
    assert.equal(health.status, 200);
    assert.match(health.body, /"ok":true/);

    const noToken = await request("/mcp", { method: "POST" });
    assert.equal(noToken.status, 401);
  });
});
