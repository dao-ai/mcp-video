import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, it } from "node:test";
import {
  getScenePreview,
  registerScenePreview,
  renderScenePreviewPage,
  sceneFrameSrc,
  sceneInlineFilePath,
  pruneScenePreviews,
  SCENE_PREVIEW_TTL_MS,
} from "../src/scene-preview.js";

const inlineFile = path.join(os.tmpdir(), "inline-123.html");
const baseInput = {
  targetUrl: pathToFileURL(inlineFile).href,
  servedInline: true,
  width: 1080,
  height: 1920,
  durationSec: 6,
  fps: 30,
  startOffsetSec: 0,
};

describe("scene preview session", () => {
  it("注册后可按 id 取回会话", () => {
    const scene = registerScenePreview(baseInput);
    const found = getScenePreview(scene.id);
    assert.ok(found);
    assert.equal(found?.width, 1080);
    assert.equal(found?.height, 1920);
    assert.equal(found?.durationSec, 6);
  });

  it("内联/本地文件走同源 /page 下发，外部站点走场景子域名同源代理", () => {
    const inline = registerScenePreview(baseInput);
    assert.equal(sceneFrameSrc(inline), `/scene/${inline.id}/page`);

    const external = registerScenePreview({
      ...baseInput,
      targetUrl: "https://example.com/render/demo?x=1",
      servedInline: false,
    });
    // 场景子域名上的原样路径：iframe 与预览壳同源，page 路径不被塞前缀
    assert.equal(sceneFrameSrc(external), "/render/demo?x=1");
  });

  it("关闭代理时外部站点退回原地址（跨源，时间轴只改时钟）", () => {
    process.env.VIDEO_MCP_SCENE_PROXY = "0";
    try {
      const external = registerScenePreview({
        ...baseInput,
        targetUrl: "https://example.com/render/demo",
        servedInline: false,
      });
      assert.equal(sceneFrameSrc(external), "https://example.com/render/demo");
    } finally {
      delete process.env.VIDEO_MCP_SCENE_PROXY;
    }
  });

  it("把 file:// 目标解析回磁盘路径", () => {
    const scene = registerScenePreview(baseInput);
    const filePath = sceneInlineFilePath(scene);
    assert.equal(filePath, inlineFile);

    const external = registerScenePreview({
      ...baseInput,
      targetUrl: "https://example.com/a",
      servedInline: false,
    });
    assert.equal(sceneInlineFilePath(external), undefined);
  });

  it("预览外壳页带出画幅、时间轴与 iframe", () => {
    const scene = registerScenePreview(baseInput);
    const html = renderScenePreviewPage(scene);
    assert.match(html, /1080×1920/);
    assert.match(html, /max="6000"/);
    assert.match(html, /<iframe id="frame"/);
    assert.match(html, /class="stage"/);
    assert.match(html, /class="side"/);
    assert.match(html, /id="restart"/);
    assert.match(html, /id="playIcon"/);
    assert.match(html, /id="prevFrame"/);
    assert.match(html, /id="nextFrame"/);
    assert.match(html, /\/scene\//);
    assert.match(html, /window\.__seek/);
  });

  it("外壳页区分跨源、未暴露与可 seek 三种状态", () => {
    const html = renderScenePreviewPage(registerScenePreview(baseInput));
    // 三态各自的判定与文案都在页内脚本里，跨源不再被误报成「未暴露 __seek」
    assert.match(html, /return "cross-origin"/);
    assert.match(html, /return "missing"/);
    assert.match(html, /return "seekable"/);
    assert.match(html, /跨源/);
    assert.match(html, /浏览器不允许读取 iframe 内部/);
    assert.match(html, /未暴露 window\.__seek/);
    assert.match(html, /status\.dataset\.state = state/);
    // 页面 load 到 __seek 挂上之间先标 probing，避免误报「未暴露」
    assert.match(html, /renderStatus\("probing"\)/);
    assert.match(html, /function probeSeek/);
  });

  it("过期会话被清理并回收临时文件", async () => {
    let cleaned = 0;
    const scene = registerScenePreview({
      ...baseInput,
      cleanup: async () => {
        await Promise.resolve();
        cleaned += 1;
      },
    });
    assert.ok(getScenePreview(scene.id));
    await pruneScenePreviews(Date.now() + SCENE_PREVIEW_TTL_MS + 1);
    assert.equal(getScenePreview(scene.id), undefined);
    assert.equal(cleaned, 1);
  });
});
