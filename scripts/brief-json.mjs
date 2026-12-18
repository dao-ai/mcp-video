// 把「机枢日报」Markdown 解析成竖版视频用的精简 JSON
// 用法：node scripts/brief-json.mjs [--date 2026-12-18] [--src <md路径>] [--out <json路径>]
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const getArg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const today = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Shanghai",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
}).format(new Date());
const date = getArg("date", today);
const src = getArg("src", `E:\\ai\\ainews\\公众号\\${date}-机枢日报.md`);
const out = getArg("out", path.resolve("data", `brief-${date}.json`));

if (!fs.existsSync(src)) {
  console.error(`❌ 找不到日报：${src}`);
  process.exit(2);
}

const text = fs.readFileSync(src, "utf8").replace(/\r\n/g, "\n");
const lines = text.split("\n");

const isHeading = (l, level) => new RegExp(`^${"#".repeat(level)}\\s+\\S`).test(l);
const stripMd = (s) =>
  s
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/^[-*]\s+/, "")
    .trim();

// 主标题：第一个一级标题
const titleIdx = lines.findIndex((l) => isHeading(l, 1));
const title = titleIdx >= 0 ? stripMd(lines[titleIdx].replace(/^#\s+/, "")) : "机枢日报";

// 标题后的第一段正文作为导语
let lead = "";
for (let i = titleIdx + 1; i < lines.length; i += 1) {
  const l = lines[i].trim();
  if (!l) continue;
  if (l.startsWith("#")) break;
  lead = stripMd(l);
  break;
}

// 按二级标题切块
const blocks = [];
let current = null;
for (let i = titleIdx + 1; i < lines.length; i += 1) {
  const line = lines[i];
  if (isHeading(line, 2)) {
    current = { heading: stripMd(line.replace(/^##\s+/, "")), paras: [] };
    blocks.push(current);
    continue;
  }
  const l = line.trim();
  if (!l || l.startsWith("#")) continue;
  if (current) current.paras.push(stripMd(l));
}

const cutSentence = (s, max = 46) => {
  if (s.length <= max) return s;
  const head = s.slice(0, max);
  const lastStop = Math.max(head.lastIndexOf("。"), head.lastIndexOf("；"), head.lastIndexOf("，"));
  return `${head.slice(0, lastStop > 12 ? lastStop : max)}…`;
};

// 按标点切句，避免把一句话攔腰截断（截断后 TTS 会念出半句，屏幕上也是「每块 GPU 按小…」）
const splitSentences = (text) =>
  (String(text ?? "").match(/[^。！？]+[。！？]?/g) ?? []).map((s) => s.trim()).filter(Boolean);

const trimTo = (text, max) => {
  if (text.length <= max) return text;
  const head = text.slice(0, max);
  const cut = Math.max(head.lastIndexOf("。"), head.lastIndexOf("，"), head.lastIndexOf("；"));
  return `${cut > 8 ? head.slice(0, cut) : head}。`;
};

// 一段 → 「结论句」+「细节句」，都按整句收尾，不留省略号
const splitLead = (paragraph, leadMax = 42, detailMax = 72) => {
  if (!paragraph) return { point: "", detail: "" };
  const sents = splitSentences(paragraph);
  if (sents.length === 0) return { point: "", detail: "" };
  const point = trimTo(sents[0], leadMax);
  const rest = sents.slice(1).join("");
  return { point, detail: rest ? trimTo(rest, detailMax) : "" };
};

const numbered = blocks
  .map((b) => {
    const m = /^(\d+)[.、]\s*(.+)$/.exec(b.heading);
    return m ? { n: Number(m[1]), heading: m[2].trim(), paras: b.paras } : null;
  })
  .filter(Boolean)
  .map((b) => {
    const { point, detail } = splitLead(b.paras[0] ?? "");
    return { n: b.n, heading: b.heading, point, detail };
  });

const closingBlock = blocks.find((b) => /^一句判断/.test(b.heading));
const closing = closingBlock?.paras[0] ? cutSentence(closingBlock.paras[0], 60) : "";
const briefBlock = blocks.find((b) => /^速览/.test(b.heading));

const disclaimer =
  [...lines].reverse().find((l) => /由\s*AI|AI\s*采集|信息截至/.test(l)) ?? "";

const sections = numbered.slice(0, 5);
if (sections.length === 0 && briefBlock?.paras?.length) {
  sections.push(
    ...briefBlock.paras
      .slice(0, 5)
      .map((p, i) => ({ n: i + 1, heading: "速览", ...splitLead(p) })),
  );
}

if (sections.length === 0) {
  console.error("❌ 解析不出任何条目，检查日报格式");
  process.exit(3);
}

const payload = {
  date,
  title,
  lead: cutSentence(lead, 40),
  sections,
  closing,
  disclaimer: cutSentence(stripMd(disclaimer), 42),
  // 与页面 brief-scene.tsx 的节奏一致：开场 5.2s + 每条 5.2s + 结尾 6.4s
  durationSec: Number((5.2 + sections.length * 5.2 + 6.4).toFixed(1)),
  generatedAt: new Date().toISOString(),
  source: src,
};

fs.mkdirSync(path.dirname(out), { recursive: true });
const json = `${JSON.stringify(payload, null, 2)}\n`;
fs.writeFileSync(out, json, "utf8");
fs.writeFileSync(path.resolve("data", "brief-latest.json"), json, "utf8");

console.log(
  JSON.stringify(
    { ok: true, date, sections: sections.length, title, out, latest: path.resolve("data", "brief-latest.json") },
    null,
    2,
  ),
);
