import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  assetExtension,
  fetchValidated,
  isPrivateAddress,
  isPrivateAssetHostname,
  mediaAssetKind,
  mediaAssetHtml,
} from "../src/media.js";

describe("生成式/本地素材画布", () => {
  it("识别常见图片和视频格式", () => {
    assert.equal(mediaAssetKind("cover.png"), "image");
    assert.equal(mediaAssetKind("clip.MOV"), "video");
    assert.equal(mediaAssetKind("asset.txt"), undefined);
  });

  it("图片素材生成可定位的内联画布", () => {
    const html = mediaAssetHtml("C:\\temp\\cover.jpg", "contain");
    assert.match(html, /<img id="asset"/);
    assert.match(html, /object-fit:contain/);
    assert.match(html, /window\.__seek/);
  });

  it("视频素材生成可定位的 video 画布", () => {
    const html = mediaAssetHtml("C:\\temp\\clip.mp4", "cover");
    assert.match(html, /<video id="asset"/);
    assert.match(html, /object-fit:cover/);
    assert.match(html, /currentTime=ms\/1000/);
  });

  it("不支持格式会明确报错", () => {
    assert.throws(() => mediaAssetHtml("asset.txt"), /不支持的素材格式/);
  });

  it("识别私网地址与本机主机名", () => {
    assert.equal(isPrivateAddress("127.0.0.1"), true);
    assert.equal(isPrivateAddress("10.0.0.2"), true);
    assert.equal(isPrivateAddress("172.20.0.4"), true);
    assert.equal(isPrivateAddress("192.168.1.10"), true);
    assert.equal(isPrivateAddress("8.8.8.8"), false);
    assert.equal(isPrivateAssetHostname("localhost"), true);
    assert.equal(isPrivateAssetHostname("example.com"), false);
  });

  it("按 MIME 或 URL 后缀选择安全扩展名", () => {
    assert.equal(assetExtension("image/png", new URL("https://example.com/a")), ".png");
    assert.equal(assetExtension("video/mp4", new URL("https://example.com/a.bin")), ".mp4");
    assert.equal(assetExtension(null, new URL("https://example.com/a.webp")), ".webp");
    assert.equal(assetExtension("application/octet-stream", new URL("https://example.com/a.txt")), undefined);
  });
});

describe("重定向下载安全（SSRF 防护）", () => {
  it("302 跳转到私网地址会被拒绝", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = () => {
      calls += 1;
      return Promise.resolve(new Response(null, {
        status: 302,
        headers: { location: "http://127.0.0.1/secret" },
      }));
    };
    await assert.rejects(
      () => fetchValidated("https://example.com/a.png", undefined, { fetchImpl }),
      /私网/,
    );
    assert.equal(calls, 1, "发现私网跳转后立即中止，不再向目标发请求");
  });

  it("跳转到云元数据地址同样被拒绝", async () => {
    const fetchImpl: typeof fetch = () =>
      Promise.resolve(new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } }));
    await assert.rejects(
      () => fetchValidated("https://example.com/a.png", undefined, { fetchImpl }),
      /私网/,
    );
  });

  it("allowPrivate=true 时允许跟随私网跳转", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = () => {
      calls += 1;
      if (calls === 1) {
        return Promise.resolve(new Response(null, { status: 302, headers: { location: "http://127.0.0.1:8080/a.png" } }));
      }
      return Promise.resolve(new Response("ok", { status: 200 }));
    };
    const res = await fetchValidated("https://example.com/a.png", undefined, {
      fetchImpl,
      allowPrivate: true,
    });
    assert.equal(await res.text(), "ok");
    assert.equal(calls, 2);
  });

  it("重定向超过上限会报错", async () => {
    const fetchImpl: typeof fetch = () =>
      Promise.resolve(new Response(null, { status: 302, headers: { location: "https://example.com/loop" } }));
    await assert.rejects(
      () => fetchValidated("https://example.com/a.png", undefined, { fetchImpl, maxRedirects: 3 }),
      /重定向次数超过上限/,
    );
  });
});
