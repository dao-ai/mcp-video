#!/usr/bin/env node
/**
 * 抖音网页端半自动上传（走创作者中心的正常上传流程，不碰开放平台）。
 *
 * 为什么不用开放平台：2025-08-19 起「发布内容至抖音」能力收紧——不对个体工商户开放，
 * 企业主体要注册资本 ≥50 万且注册满 1 年，且只给创作工具/社区/硬件/游戏类应用，
 * 个人身份根本创建不了移动/网站应用。所以走这条路。
 *
 * 做法：用本机 Chrome 打开创作者中心，复用一次扫码登录的浏览器配置，自动选文件、
 * 填标题与简介、上传封面；默认停在「发布」按钮前，由人按最后一下（--click-publish 可省）。
 *
 * 用法：
 *   node scripts/douyin-upload-web.mjs --check                    # 只打开看是否已登录
 *   node scripts/douyin-upload-web.mjs --from-pack publish/2026-12-18-douyin
 *   ... --click-publish                                          # 连发布也点掉
 *   ... --keep-open                                              # 结束后不关浏览器
 * 退出码：0 成功；2 参数问题；3 需要扫码登录；4 页面结构对不上/上传失败
 */
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";

const argv = process.argv.slice(2);
const flag = (name, fallback = undefined) => {
  const i = argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = argv[i + 1];
  return v && !v.startsWith("--") ? v : true;
};
const has = (name) => argv.includes(`--${name}`);

const PROFILE = path.resolve(".cache", "douyin-profile");
const SHOT_DIR = path.resolve("logs", "douyin-web");
const UPLOAD_URL = "https://creator.douyin.com/creator-micro/content/upload";

const chromeCandidates = [
  process.env.CHROME_PATH,
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
].filter(Boolean);
const executablePath = chromeCandidates.find((p) => fs.existsSync(p));
if (!executablePath) {
  console.error("找不到 Chrome/Edge，可用 CHROME_PATH 指定");
  process.exit(2);
}

fs.mkdirSync(SHOT_DIR, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const shot = async (page, name) => {
  const file = path.join(SHOT_DIR, `${stamp}-${name}.png`);
  await page.screenshot({ path: file, fullPage: false }).catch(() => {});
  return file;
};
const log = (msg) => console.error(`[${new Date().toLocaleTimeString()}] ${msg}`);

function readPack(dir) {
  const video = path.join(dir, "video.mp4");
  if (!fs.existsSync(video)) throw new Error(`发布包里没有 video.mp4：${dir}`);
  const title = fs.existsSync(path.join(dir, "title.txt"))
    ? fs.readFileSync(path.join(dir, "title.txt"), "utf8").trim()
    : "";
  let desc = fs.existsSync(path.join(dir, "desc.txt")) ? fs.readFileSync(path.join(dir, "desc.txt"), "utf8").trim() : "";
  // 标题单独填，正文里去掉重复的首行标题
  const lines = desc.split("\n");
  if (lines[0]?.trim() === title) desc = lines.slice(1).join("\n").trim();
  const cover = path.join(dir, "cover.png");
  return { video, title, desc, cover: fs.existsSync(cover) ? cover : null };
}

const main = async () => {
  const checkOnly = has("check");
  const packDir = flag("from-pack");
  if (!checkOnly && (!packDir || packDir === true)) {
    console.error("缺少 --from-pack <发布包目录>（或只用 --check 看登录态）");
    process.exit(2);
  }
  const pack = packDir && packDir !== true ? readPack(path.resolve(packDir)) : null;

  fs.mkdirSync(PROFILE, { recursive: true });
  const ctx = await chromium.launchPersistentContext(PROFILE, {
    executablePath,
    headless: false,
    viewport: { width: 1440, height: 960 },
    args: ["--disable-blink-features=AutomationControlled"],
  });
  const page = ctx.pages()[0] ?? (await ctx.newPage());

  try {
    await page.goto(UPLOAD_URL, { waitUntil: "domcontentloaded", timeout: 60000 });
    await page.waitForTimeout(3000);

    const url = page.url();
    // 登录页文案可能在 iframe 里，先把所有 frame 的文本一起看
    const frameTexts = [];
    for (const f of page.frames()) {
      const t = await f.evaluate(() => document.body?.innerText ?? "").catch(() => "");
      if (t) frameTexts.push({ url: f.url(), text: t });
    }
    const allText = frameTexts.map((f) => f.text).join("\n");
    const LOGIN_RE = /扫码登录|验证码登录|密码登录|打开「抖音APP」/;
    // 正向判据：上传页一定存在 file input；登录页没有
    const fileInputCount = await page.locator('input[type="file"]').count().catch(() => 0);
    let needLogin = /login/i.test(url) || LOGIN_RE.test(allText) || fileInputCount === 0;

    if (needLogin && has("login")) {
      log("等待扫码登录（最长 5 分钟）…");
      const deadline = Date.now() + 5 * 60 * 1000;
      while (Date.now() < deadline) {
        await page.waitForTimeout(3000);
        const n = await page.locator('input[type="file"]').count().catch(() => 0);
        if (n > 0) {
          needLogin = false;
          log("已登录");
          break;
        }
      }
      if (needLogin) {
        await shot(page, "login-timeout");
        log("登录超时，请重新执行");
        process.exit(3);
      }
      await page.goto(UPLOAD_URL, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(3000);
    }

    if (needLogin) {
      const file = await shot(page, "need-login");
      log("未登录：加 --login 重新执行，在弹出的浏览器里扫码（浏览器会保持打开等待）");
      console.log(JSON.stringify({ ok: false, needLogin: true, url, screenshot: file }, null, 2));
      process.exit(3);
    }
    log(`已登录，当前页 ${url}`);

    if (checkOnly) {
      const file = await shot(page, "logged-in");
      console.log(
        JSON.stringify(
          {
            ok: true,
            loggedIn: true,
            url,
            screenshot: file,
            debug: { frames: frameTexts.map((f) => ({ url: f.url, len: f.text.length })), textHead: allText.slice(0, 200) },
          },
          null,
          2,
        ),
      );
      return;
    }

    // 1. 选文件
    const input = page.locator('input[type="file"]').first();
    await input.waitFor({ state: "attached", timeout: 30000 });
    await input.setInputFiles(pack.video);
    log(`已提交视频：${path.basename(pack.video)}`);
    await page.waitForTimeout(5000);
    await shot(page, "after-file");

    // 进入发布页（上传页会自动跳转，兜底手动跳一次）
    if (!/publish/i.test(page.url())) {
      await page.goto("https://creator.douyin.com/creator-micro/content/publish?enter_from=publish_page", {
        waitUntil: "domcontentloaded",
      });
      await page.waitForTimeout(4000);
    }
    log(`发布页 ${page.url()}`);

    // 2. 标题
    const titleBox = page
      .locator('input[placeholder*="作品标题"], input[placeholder*="标题"], .title-input input')
      .first();
    if (await titleBox.count()) {
      await titleBox.fill(pack.title.slice(0, 30));
      log(`标题：${pack.title.slice(0, 30)}`);
    } else {
      log("⚠ 没找到标题输入框，跳过");
    }

    // 3. 简介（富文本编辑器，可能有多个 contenteditable，取可见的那个）
    let filled = false;
    const editables = page.locator('[contenteditable="true"]');
    const n = await editables.count();
    for (let i = 0; i < n; i += 1) {
      const box = editables.nth(i);
      if (!(await box.isVisible().catch(() => false))) continue;
      await box.click();
      await page.keyboard.insertText(pack.desc);
      filled = true;
      break;
    }
    if (!filled) {
      const ta = page.locator('textarea[placeholder*="简介"], textarea').first();
      if (await ta.count()) {
        await ta.fill(pack.desc);
        filled = true;
      }
    }
    log(filled ? `简介已填 ${pack.desc.length} 字` : "⚠ 没找到简介输入框，跳过");
    await shot(page, "after-fill");

    // 4. 封面（点「选择封面」→ 上传）
    if (pack.cover) {
      try {
        const coverBtn = page.locator('text=选择封面').first();
        if (await coverBtn.count()) {
          await coverBtn.click();
          await page.waitForTimeout(1500);
          const coverInput = page.locator('input[type="file"]').last();
          await coverInput.setInputFiles(pack.cover);
          log("封面已提交");
          await page.waitForTimeout(2500);
          const done = page.locator('text=完成, text=确定').first();
          if (await done.count()) {
            await done.click().catch(() => {});
            await page.waitForTimeout(1500);
          }
        }
      } catch (err) {
        log(`⚠ 封面步骤跳过：${err.message}`);
      }
    }

    const file = await shot(page, "ready-to-publish");

    // 5. 发布（默认留给人点，避免自动发出去不可撤销）
    let published = false;
    if (has("click-publish")) {
      const btn = page.locator('button:has-text("发布")').last();
      if (await btn.count()) {
        await btn.click();
        await page.waitForTimeout(4000);
        published = true;
        await shot(page, "after-publish");
        log("已点击发布");
      } else {
        log("⚠ 没找到发布按钮");
      }
    } else {
      log("已停在发布前，请人工确认后点「发布」");
    }

    console.log(
      JSON.stringify(
        { ok: true, title: pack.title, video: pack.video, cover: pack.cover, published, screenshot: file },
        null,
        2,
      ),
    );

    if (has("keep-open") || !published) {
      log("浏览器保持打开，手动发布后自行关闭");
      await new Promise((resolve) => {
        ctx.on("close", resolve);
        setTimeout(resolve, 30 * 60 * 1000);
      });
    }
  } catch (err) {
    const file = await shot(page, "error");
    console.error(`失败：${err.message}`);
    console.log(JSON.stringify({ ok: false, error: err.message, screenshot: file, url: page.url() }, null, 2));
    process.exit(4);
  } finally {
    if (!has("keep-open")) await ctx.close().catch(() => {});
  }
};

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(4);
});
