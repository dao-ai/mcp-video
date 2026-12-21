import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  escapeHtml,
  mcpAppResourceUri,
  previewAppPage,
  previewMimeType,
  previewPage,
} from "../src/preview.js";

describe("HTTP asset preview", () => {
  it("转义预览页里的文件名", () => {
    assert.equal(escapeHtml(`<demo>"&`), "&lt;demo&gt;&quot;&amp;");
  });

  it("按扩展名识别媒体类型", () => {
    assert.equal(previewMimeType("video.webm"), "video/webm");
    assert.equal(previewMimeType("still.png"), "image/png");
    assert.equal(previewMimeType("video.mp4"), "video/mp4");
  });

  it("生成可切换多成片的 HTML5 预览页", () => {
    const html = previewPage("r123", [
      { name: "demo.mp4", path: "/tmp/demo.mp4", mimeType: "video/mp4" },
      { name: "demo-square.mp4", path: "/tmp/demo-square.mp4", mimeType: "video/mp4" },
    ]);
    assert.match(html, /<video id="preview"/);
    assert.match(html, /demo-square\.mp4/);
    assert.match(html, /\/assets\/r123\/demo\.mp4/);
  });

  it("生成 MCP App 资源 URI 与嵌入资源页", () => {
    assert.equal(mcpAppResourceUri("r123"), "ui://mcp-video/preview/r123");
    const html = previewAppPage("r123", [
      { name: "demo.mp4", path: "/tmp/demo.mp4", mimeType: "video/mp4" },
    ]);
    assert.match(html, /渲染资产已就绪/);
    assert.match(html, /demo\.mp4/);
  });
});
