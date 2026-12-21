import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderTemplateHtml, TEMPLATE_TYPES } from "../src/templates.js";

describe("结构化视频模板", () => {
  it("提供标题、新闻、倒计时、图表和名言五类模板", () => {
    assert.deepEqual(TEMPLATE_TYPES, ["title", "news", "countdown", "chart", "quote"]);
  });

  it("标题模板包含 window.__seek 与转义文本", () => {
    const html = renderTemplateHtml({
      template: "title",
      title: "<AI> & 数据",
      subtitle: "2026",
      accent: "#00aaff",
    });
    assert.match(html, /&lt;AI&gt; &amp; 数据/);
    assert.match(html, /window\.__seek/);
  });

  it("新闻模板最多渲染八个条目", () => {
    const html = renderTemplateHtml({
      template: "news",
      title: "今日速览",
      items: Array.from({ length: 12 }, (_, i) => `条目${i + 1}`),
    });
    assert.match(html, /条目1/);
    assert.match(html, /条目8/);
    assert.doesNotMatch(html, /条目9/);
  });

  it("倒计时模板以数字为初始画面并挂时钟", () => {
    const html = renderTemplateHtml({
      template: "countdown",
      title: "5",
      subtitle: "倒计时",
    });
    assert.match(html, />5<\/h1>/);
    assert.match(html, /window\.__seek/);
  });
});
