import assert from "node:assert/strict";
import http from "node:http";
import { describe, it } from "node:test";
import {
  proxySceneRequest,
  sceneHost,
  sceneIdFromHost,
  sceneProxyOrigin,
  sceneProxyPath,
  SCENE_HOST_SUFFIX,
  SCENE_PREVIEW_PATH,
} from "../src/scene-proxy.js";
import { registerScenePreview } from "../src/scene-preview.js";

const scene = (targetUrl: string) =>
  registerScenePreview({
    targetUrl,
    servedInline: false,
    width: 1080,
    height: 1920,
    durationSec: 4,
    fps: 30,
    startOffsetSec: 0,
  });

describe("scene proxy", () => {
  it("只为 http(s) 目标开启，内联/本地文件不代理", () => {
    assert.equal(sceneProxyOrigin("https://example.com/a"), "https://example.com");
    assert.equal(sceneProxyOrigin("http://localhost:3100/render/demo"), "http://localhost:3100");
    assert.equal(sceneProxyOrigin("file:///E:/a/scene.html"), undefined);

    process.env.VIDEO_MCP_SCENE_PROXY = "0";
    try {
      assert.equal(sceneProxyOrigin("https://example.com/a"), undefined);
    } finally {
      delete process.env.VIDEO_MCP_SCENE_PROXY;
    }
  });

  it("场景子域名可解析回场景 id", () => {
    const id = "3f2504e0-4f89-11d3-9a0c-0305e82c3301";
    assert.equal(sceneHost(id), `${id}${SCENE_HOST_SUFFIX}`);
    assert.equal(sceneIdFromHost(`${id}.scene.localhost:3011`), id);
    assert.equal(sceneIdFromHost(`${id}.SCENE.localhost`), id);
    assert.equal(sceneIdFromHost("127.0.0.1:3011"), undefined);
    assert.equal(sceneIdFromHost(`not-a-uuid.scene.localhost:3011`), undefined);
    assert.equal(sceneIdFromHost(undefined), undefined);
  });

  it("iframe 地址保留原站 path 与 query（路径形状不变，页面才能同源认路）", () => {
    assert.equal(
      sceneProxyPath("http://localhost:3100/render/demo?theme=dark"),
      "/render/demo?theme=dark",
    );
    assert.equal(sceneProxyPath("https://example.com"), "/");
    assert.equal(SCENE_PREVIEW_PATH, "/__preview");
  });

  it("把请求转发到目标 origin 并回写响应", async () => {
    const upstream = http.createServer((req, res) => {
      assert.equal(req.headers.host, `localhost:${port}`);
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<h1>${req.url}</h1>`);
    });
    const port = await new Promise<number>((resolve) => {
      upstream.listen(0, "127.0.0.1", () => {
        const address = upstream.address();
        resolve(typeof address === "object" && address ? address.port : 0);
      });
    });

    const ok = scene(`http://localhost:${port}/render/demo`);
    const captured = await callProxy(ok, "/render/demo?x=1");
    assert.equal(captured.status, 200);
    assert.equal(captured.body, "<h1>/render/demo?x=1</h1>");

    // 双斜杠路径不会跳出登记 origin：仍由同一 upstream 处理
    const sneaky = await callProxy(ok, "//example.com/secret");
    assert.equal(sneaky.status, 200);
    assert.equal(sneaky.body, "<h1>//example.com/secret</h1>");

    upstream.closeAllConnections();
    upstream.close();
  });
});

function callProxy(
  target: ReturnType<typeof scene>,
  rest: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    let status = 0;
    let headersWritten = false;
    const res = {
      get headersSent() {
        return headersWritten;
      },
      writeHead(next: number) {
        status = next;
        headersWritten = true;
        return res;
      },
      end(body?: string | Uint8Array) {
        resolve({ status, body: body == null ? "" : String(body) });
      },
    } as unknown as http.ServerResponse;
    proxySceneRequest({
      scene: target,
      rest,
      method: "GET",
      headers: { host: "abc.scene.localhost:3011" },
      res,
    }).catch(reject);
  });
}
