import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { resolveLocalPageFile, slugify } from "../src/env.js";
import {
  isCancelled,
  CancelledError,
  planAutoShards,
  planShards,
  planSizeTargets,
  resolveFrameSync,
  SIZE_PRESETS,
  TRANSITION_TYPES,
  TRANSPARENT_FORMATS,
  resolveTransparentFormat,
} from "../src/render.js";
import { idempotencyIdentity } from "../src/idempotency.js";
import { bearerAuthorized, bearerToken } from "../src/http.js";
import { estimateRender, resolveBudget } from "../src/estimate.js";
import { getSetupGuide } from "../src/doctor.js";

describe("HTTP 主机与来源白名单", () => {
  it("CSV 环境变量解析为去空白列表", () => {
    assert.deepEqual(parseCsvList("localhost, example.com"), ["localhost", "example.com"]);
  });

  it("主机白名单精确匹配带端口的 Host", () => {
    assert.equal(hostAllowed("localhost:3001", ["localhost"]), true);
    assert.equal(hostAllowed("evil.example", ["localhost"]), false);
  });

  it("来源白名单拒绝未授权 Origin", () => {
    assert.equal(originAllowed("https://app.example", ["https://app.example"]), true);
    assert.equal(originAllowed("https://evil.example", ["https://app.example"]), false);
    assert.equal(originAllowed(undefined, []), true);
  });

  it("CORS 响应只为授权来源生成头", () => {
    assert.deepEqual(corsHeaders("https://evil.example", ["https://app.example"]), {});
    assert.equal(
      corsHeaders("https://app.example", ["https://app.example"])["access-control-allow-origin"],
      "https://app.example",
    );
  });
});
import { corsHeaders, hostAllowed, originAllowed, parseCsvList } from "../src/http.js";

describe("生成式适配器响应", () => {
  it("识别顶层和 data 内的任务 id", () => {
    assert.equal(extractTaskId({ taskId: "task-1" }), "task-1");
    assert.equal(extractTaskId({ data: { job_id: "job-2" } }), "job-2");
  });

  it("归一化完成、失败和运行状态", () => {
    assert.equal(normalizeStatus({ status: "succeeded", output: ["https://example.com/a.mp4"] }).status, "done");
    assert.equal(normalizeStatus({ status: "failed", message: "quota" }).status, "error");
    assert.equal(normalizeStatus({ status: "running" }).status, "running");
  });
});
import { extractTaskId, normalizeStatus } from "../src/generator.js";

describe("平台合规标识", () => {
  it("转义 drawtext 文本中的特殊字符", () => {
    assert.equal(escapeDrawtextText("AI:生成%内容"), "AI\\:生成\\%内容");
  });

  it("生成右下角水印滤镜", () => {
    const filter = complianceDrawtextFilter("AI生成内容");
    assert.match(filter, /drawtext=text='AI生成内容'/);
    assert.match(filter, /x=w-tw-24:y=h-th-24/);
  });

  it("生成来源清晰的 JSON provenance", () => {
    const manifest = buildComplianceManifest(
      "D:\\renders\\demo.mp4",
      {
        aiGenerated: true,
        labelText: "AI生成内容",
        sourcePlatform: "即梦",
        model: "seedream",
      },
      { jobId: "r123" },
    );
    assert.equal(manifest.aiGenerated, true);
    assert.equal(manifest.sourcePlatform, "即梦");
    assert.equal(manifest.jobId, "r123");
  });
});
import {
  buildComplianceManifest,
  complianceDrawtextFilter,
  escapeDrawtextText,
} from "../src/compliance.js";

describe("跨平台环境修复指南", () => {
  it("Windows 返回 winget/choco 命令", () => {
    const guide = getSetupGuide("win32");
    assert.equal(guide.platform, "win32");
    assert.ok(guide.browser.some((line) => line.includes("winget")));
    assert.ok(guide.ffmpeg.some((line) => line.includes("winget") || line.includes("choco")));
  });

  it("macOS 返回 brew 命令", () => {
    const guide = getSetupGuide("darwin");
    assert.ok(guide.browser.every((line) => line.includes("brew")));
    assert.ok(guide.ffmpeg[0].includes("brew"));
  });

  it("Linux 返回 apt 或发行版包提示", () => {
    const guide = getSetupGuide("linux");
    assert.ok(guide.browser.some((line) => line.includes("apt")));
    assert.ok(guide.ffmpeg[0].includes("apt"));
  });
});

describe("本地页面文件兜底（page 写成路径时自动转 file://）", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-video-page-"));
  const htmlPath = path.join(dir, "scene.html");
  fs.writeFileSync(htmlPath, "<html><body>x</body></html>", "utf8");

  it("真实存在的相对路径按 cwd 解析成 file:// URL", () => {
    const url = resolveLocalPageFile(path.basename(htmlPath), dir);
    assert.ok(url);
    assert.ok(url.startsWith("file://"));
    assert.ok(url.includes("scene.html"));
  });

  it("绝对路径同样转成 file:// URL", () => {
    const url = resolveLocalPageFile(htmlPath, dir);
    assert.equal(url, pathToFileURL(htmlPath).href);
  });

  it("路由、URL、目录、不存在的路径都交回原来的路由逻辑", () => {
    assert.equal(resolveLocalPageFile("/render/demo", dir), undefined); // 无扩展名
    assert.equal(resolveLocalPageFile("https://example.com/a.html", dir), undefined);
    assert.equal(resolveLocalPageFile("file:///C:/a.html", dir), undefined); // 已是 file URL
    assert.equal(resolveLocalPageFile(dir, dir), undefined); // 目录
    assert.equal(resolveLocalPageFile("./not-exists.html", dir), undefined);
    assert.equal(resolveLocalPageFile("render", dir), undefined); // 光秃秃的词
  });
});

describe("slugify", () => {
  it("空格与路径非法字符换成短横线", () => {
    assert.equal(slugify("我的 视频 v2"), "我的-视频-v2");
    assert.equal(slugify("a/b\\c:d*e?f\"g<h>i|j"), "a-b-c-d-e-f-g-h-i-j");
  });

  it("连续短横线合并、首尾短横线去掉", () => {
    assert.equal(slugify("  --demo --  "), "demo");
    assert.equal(slugify("a   b"), "a-b");
  });

  it("清洗后为空时给一个带时间戳的兜底名", () => {
    const name = slugify("***");
    assert.match(name, /^video-\d+$/);
  });
});

describe("渲染预算预估", () => {
  it("按时长、帧率和份数估算帧数与磁盘", () => {
    const estimate = estimateRender({
      width: 1080,
      height: 1920,
      durationSec: 10,
      fps: 30,
      copies: 2,
      keepFrames: false,
    });
    assert.equal(estimate.frames, 600);
    assert.ok(estimate.estimatedOutputBytes > 0);
    assert.ok(estimate.estimatedTempBytes > 0);
    assert.equal(
      estimate.estimatedDiskBytes,
      estimate.estimatedOutputBytes + estimate.estimatedFrameBytes + estimate.estimatedTempBytes,
    );
  });

  it("透明和保留帧会提高预估占用", () => {
    const normal = estimateRender({ width: 1080, height: 1920, durationSec: 5, fps: 30 });
    const transparentKeep = estimateRender({
      width: 1080,
      height: 1920,
      durationSec: 5,
      fps: 30,
      transparent: true,
      keepFrames: true,
    });
    assert.ok(transparentKeep.estimatedDiskBytes > normal.estimatedDiskBytes);
  });

  it("耗时随分辨率升高而增加（高分辨率不再被低估）", () => {
    const small = estimateRender({ width: 640, height: 360, durationSec: 10, fps: 30 });
    const full = estimateRender({ width: 1920, height: 1080, durationSec: 10, fps: 30 });
    const uhd = estimateRender({ width: 3840, height: 2160, durationSec: 10, fps: 30 });
    assert.ok(small.estimatedSeconds < full.estimatedSeconds);
    assert.ok(full.estimatedSeconds < uhd.estimatedSeconds);
    // 4K 像素是 1080p 的 4 倍，耗时也应按约 4 倍放大（允许 ceil 取整误差）
    assert.ok(uhd.estimatedSeconds >= full.estimatedSeconds * 3.9);
  });

  it("1080p 基准耗时含 1.5 安全系数", () => {
    // 10 秒 × 30fps = 300 帧，1080p 基准 0.09 秒/帧 × 1.5 = 40.5 → 41 秒
    const estimate = estimateRender({ width: 1920, height: 1080, durationSec: 10, fps: 30 });
    assert.equal(estimate.estimatedSeconds, 41);
  });

  it("非法尺寸不会让耗时估算为 0", () => {
    const estimate = estimateRender({ width: 0, height: 0, durationSec: 10, fps: 30 });
    assert.ok(estimate.estimatedSeconds > 0);
  });

  it("环境预算只接受非负有限值", () => {
    assert.deepEqual(resolveBudget({} as NodeJS.ProcessEnv), { maxBytes: 0, maxSeconds: 0 });
    assert.deepEqual(
      resolveBudget({
        VIDEO_MCP_BUDGET_BYTES: "100",
        VIDEO_MCP_BUDGET_SECONDS: "20",
      } as NodeJS.ProcessEnv),
      { maxBytes: 100, maxSeconds: 20 },
    );
  });
});

describe("取消语义", () => {
  it("CancelledError 能被 isCancelled 认出来", () => {
    assert.equal(isCancelled(new CancelledError()), true);
    // 跨包里 name 相同也算（防止 instanceof 在打包后失效）
    const foreign = new Error("x");
    foreign.name = "CancelledError";
    assert.equal(isCancelled(foreign), true);
  });

  it("普通错误不会被误判成取消", () => {
    assert.equal(isCancelled(new Error("ffmpeg 挂了")), false);
    assert.equal(isCancelled("字符串"), false);
    assert.equal(isCancelled(undefined), false);
  });
});

describe("分片切分", () => {
  it("单分片就是整段", () => {
    assert.deepEqual(planShards(450, 1), [{ from: 0, to: 450 }]);
  });

  it("整除时每片帧数相等且首尾相接", () => {
    assert.deepEqual(planShards(450, 3), [
      { from: 0, to: 150 },
      { from: 150, to: 300 },
      { from: 300, to: 450 },
    ]);
  });

  it("除不尽时最后一片收短，总帧数不变、区间不重叠", () => {
    const plan = planShards(100, 3);
    assert.deepEqual(plan, [
      { from: 0, to: 34 },
      { from: 34, to: 68 },
      { from: 68, to: 100 },
    ]);
    const total = plan.reduce((sum, b) => sum + (b.to - b.from), 0);
    assert.equal(total, 100);
    for (let i = 1; i < plan.length; i += 1) assert.equal(plan[i].from, plan[i - 1].to);
  });

  it("分片数不超过帧数，也不超过 4", () => {
    assert.equal(planShards(2, 4).length, 2);
    assert.equal(planShards(1000, 9).length, 4);
    assert.deepEqual(planShards(1, 4), [{ from: 0, to: 1 }]);
  });
});

describe("自动分片策略", () => {
  const GB = 1024 ** 3;
  const base = { totalFrames: 450, logicalCpus: 8, freeMemBytes: 4 * GB, pipeline: true };

  it("普通机器 15 秒片自动 2 片", () => {
    assert.equal(planAutoShards(base), 2);
  });

  it("短片（不足 8 秒）不分片", () => {
    assert.equal(planAutoShards({ ...base, totalFrames: 239 }), 1);
    // 8 秒整（240 帧）开始分
    assert.equal(planAutoShards({ ...base, totalFrames: 240 }), 2);
  });

  it("透明底、非边采边编、核数不足、内存紧张都不分片", () => {
    assert.equal(planAutoShards({ ...base, transparent: true }), 1);
    assert.equal(planAutoShards({ ...base, pipeline: false }), 1);
    assert.equal(planAutoShards({ ...base, logicalCpus: 2 }), 1);
    assert.equal(planAutoShards({ ...base, freeMemBytes: 1 * GB }), 1);
  });

  it("只有大核机的长片才上 3 片", () => {
    assert.equal(planAutoShards({ ...base, logicalCpus: 16, totalFrames: 900 }), 3);
    assert.equal(planAutoShards({ ...base, logicalCpus: 16, totalFrames: 899 }), 2);
    assert.equal(planAutoShards({ ...base, logicalCpus: 8, totalFrames: 1200 }), 2);
  });
});

describe("每帧同步帧数", () => {
  it("默认 single，显式 double 才等两帧", () => {
    assert.equal(resolveFrameSync(undefined), "single");
    assert.equal(resolveFrameSync("double"), "double");
    assert.equal(resolveFrameSync("single"), "single");
    // 非法值按默认处理，不让 CLI 拼错一个词就整条渲染失败
    assert.equal(resolveFrameSync("triple"), "single");
  });
});

describe("转场类型", () => {
  it("包含最常用的几个，且没有重复项", () => {
    for (const name of ["fade", "dissolve", "fadeblack", "slideleft", "wipeleft"]) {
      assert.ok((TRANSITION_TYPES as readonly string[]).includes(name), `缺少 ${name}`);
    }
    assert.equal(new Set(TRANSITION_TYPES).size, TRANSITION_TYPES.length);
  });
});

describe("透明底格式", () => {
  it("默认选择 VP9 WebM，并列出 HEVC 选项供显式拒绝", () => {
    assert.equal(resolveTransparentFormat(undefined), "webm");
    assert.equal(resolveTransparentFormat("webm"), "webm");
    assert.equal(resolveTransparentFormat("hevc"), "hevc");
    assert.deepEqual(TRANSPARENT_FORMATS, ["webm", "hevc"]);
  });
});

describe("HTTP Bearer 鉴权", () => {
  it("只接受 Bearer 格式并取出令牌", () => {
    assert.equal(bearerToken("Bearer secret-token"), "secret-token");
    assert.equal(bearerToken("Basic secret-token"), undefined);
  });

  it("同值通过、错值或长度不一致拒绝", () => {
    assert.equal(bearerAuthorized("Bearer 1234567890123456", "1234567890123456"), true);
    assert.equal(bearerAuthorized("Bearer wrong", "1234567890123456"), false);
    assert.equal(bearerAuthorized(undefined, "1234567890123456"), false);
  });
});

describe("幂等任务键", () => {
  it("显式键稳定，忽略 waitSec 和键字段", () => {
    const first = idempotencyIdentity(
      "render_video",
      { page: "/demo", durationSec: 6, waitSec: 40, idempotencyKey: "retry-1" },
      undefined,
    );
    const retry = idempotencyIdentity(
      "render_video",
      { page: "/demo", durationSec: 6, waitSec: 120, idempotencyKey: "retry-1" },
      undefined,
    );
    assert.ok(first);
    assert.ok(retry);
    assert.equal(first.hash, retry.hash);
    assert.equal(first.fingerprint, retry.fingerprint);
  });

  it("参数变化会改变指纹，工具和请求 id 会隔离键空间", () => {
    const original = idempotencyIdentity("render_video", { page: "/demo", durationSec: 6, idempotencyKey: "same" }, undefined);
    const changed = idempotencyIdentity("render_video", { page: "/other", durationSec: 6, idempotencyKey: "same" }, undefined);
    const storyboard = idempotencyIdentity("render_storyboard", { page: "/demo", durationSec: 6, idempotencyKey: "same" }, undefined);
    assert.ok(original);
    assert.ok(changed);
    assert.ok(storyboard);
    assert.notEqual(original.fingerprint, changed.fingerprint);
    assert.notEqual(original.hash, storyboard.hash);
  });

  it("未提供显式键时使用 MCP 请求 id", () => {
    const result = idempotencyIdentity("render_video", { page: "/demo" }, { requestId: 42 });
    assert.ok(result);
  });
});

describe("多比例一次出", () => {
  it("不给 sizes 时退回单份，自定义宽高优先于预设", () => {
    assert.deepEqual(planSizeTargets(undefined, "square", undefined, undefined), [
      { width: 1080, height: 1080, tag: undefined },
    ]);
    assert.deepEqual(planSizeTargets(undefined, "vertical", 720, 1280), [
      { width: 720, height: 1280, tag: undefined },
    ]);
  });

  it("按给定顺序逐份出，tag 就是预设名（拿来做文件名后缀）", () => {
    assert.deepEqual(planSizeTargets(["vertical", "square", "landscape"], undefined, undefined, undefined), [
      { width: 1080, height: 1920, tag: "vertical" },
      { width: 1080, height: 1080, tag: "square" },
      { width: 1920, height: 1080, tag: "landscape" },
    ]);
  });

  it("sizes 只给一个也照它来，空数组等同没给", () => {
    assert.deepEqual(planSizeTargets(["portrait"], undefined, undefined, undefined), [
      { width: 1080, height: 1350, tag: "portrait" },
    ]);
    assert.deepEqual(planSizeTargets([], "landscape", undefined, undefined), [
      { width: 1920, height: 1080, tag: undefined },
    ]);
  });

  it("四个预设都不重复，宽高都是偶数（x264 / VP9 都要求）", () => {
    const views = Object.values(SIZE_PRESETS);
    for (const v of views) {
      assert.equal(v.width % 2, 0);
      assert.equal(v.height % 2, 0);
    }
    assert.equal(new Set(views.map((v) => `${v.width}x${v.height}`)).size, views.length);
  });
});
