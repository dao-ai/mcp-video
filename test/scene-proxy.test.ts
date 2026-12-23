import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  parseSceneProxyPath,
  rewriteSceneProxyHtml,
  sceneProxyFrameSrc,
  sceneProxyOrigin,
  sceneProxyPrefix,
} from "../src/scene-proxy.js";
import { registerScenePreview } from "../src/scene-preview.js";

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

  it("iframe 地址带上原 path 与 query", () => {
    const scene = registerScenePreview({
      targetUrl: "http://localhost:3100/render/demo?theme=dark",
      servedInline: false,
      width: 1080,
      height: 1920,
      durationSec: 4,
      fps: 30,
      startOffsetSec: 0,
    });
    assert.equal(
      sceneProxyFrameSrc(scene),
      `${sceneProxyPrefix(scene.id)}/render/demo?theme=dark`,
    );
  });

  it("解析代理路径，拒绝其他形状", () => {
    const id = "3f2504e0-4f89-11d3-9a0c-0305e82c3301";
    assert.deepEqual(parseSceneProxyPath(`/scene/${id}/proxy`), { sceneId: id, rest: "/" });
    assert.deepEqual(parseSceneProxyPath(`/scene/${id}/proxy/_next/static/a.js`), {
      sceneId: id,
      rest: "/_next/static/a.js",
    });
    assert.equal(parseSceneProxyPath(`/scene/${id}`), undefined);
    assert.equal(parseSceneProxyPath(`/scene/${id}/page`), undefined);
    assert.equal(parseSceneProxyPath(`/preview/${id}/proxy/x`), undefined);
  });

  it("HTML 改写把绝对/根相对地址换成代理前缀，并注入运行时 hook", () => {
    const id = "3f2504e0-4f89-11d3-9a0c-0305e82c3301";
    const prefix = sceneProxyPrefix(id);
    const html = `<!doctype html><html><head><meta charset="utf-8">
<script src="/_next/static/chunks/a.js"></script>
<link rel="stylesheet" href="/_next/static/css/a.css">
<style>body{background:url(/img/bg.png)}</style>
<script>self.__next_f.push([1,"\\"/_next/static/chunks/b.js\\""])</script>
</head><body><a href="http://localhost:3100/about">about</a>
<img src="//cdn.example.com/x.png"></body></html>`;
    const out = rewriteSceneProxyHtml(html, id, "http://localhost:3100");

    assert.match(out, new RegExp(`src="${prefix}/_next/static/chunks/a\\.js"`));
    assert.match(out, new RegExp(`href="${prefix}/_next/static/css/a\\.css"`));
    assert.match(out, new RegExp(`url\\(${prefix}/img/bg\\.png\\)`));
    assert.match(out, new RegExp(`${prefix}/_next/static/chunks/b\\.js`));
    assert.match(out, new RegExp(`href="${prefix}/about"`));
    // 协议相对的 CDN 地址不能被改写成代理路径
    assert.match(out, /src="\/\/cdn\.example\.com\/x\.png"/);
    // hook 必须排在页面自带脚本之前
    assert.ok(out.indexOf("__mcpVideoProxied") > 0);
    assert.ok(out.indexOf("__mcpVideoProxied") < out.indexOf("chunks/a.js"));
  });
});
