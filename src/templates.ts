export const TEMPLATE_TYPES = [
  "title",
  "news",
  "countdown",
  "chart",
  "quote",
] as const;

export type RenderTemplateType = (typeof TEMPLATE_TYPES)[number];

export interface RenderTemplateArgs {
  template: RenderTemplateType;
  title: string;
  subtitle?: string;
  items?: string[];
  accent?: string;
  durationSec?: number;
  size?: "vertical" | "square" | "landscape" | "portrait";
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function safeAccent(value?: string): string {
  return /^#[0-9a-f]{3,8}$/i.test(value ?? "") ? value! : "#7c3aed";
}

function shell(title: string, subtitle: string, accent: string, body: string): string {
  return `<!doctype html>
<html><head><meta charset="utf-8"><style>
*{box-sizing:border-box}html,body{width:100%;height:100%;margin:0;overflow:hidden}
body{background:#090b10;color:#fff;font-family:system-ui,-apple-system,"Segoe UI",sans-serif}
.stage{width:100%;height:100%;display:grid;place-items:center;position:relative}
.stage:before{content:"";position:absolute;inset:-20%;background:radial-gradient(circle at 70% 20%,${accent}55,transparent 34%),radial-gradient(circle at 20% 80%,${accent}22,transparent 28%)}
.content{position:relative;width:min(82%,1080px)}
h1,p{margin:0}h1{font-weight:850;letter-spacing:-.04em}
</style></head><body><div class="stage">${body}</div></body></html>`;
}

export function renderTemplateHtml(args: RenderTemplateArgs): string {
  const title = escapeHtml(args.title);
  const subtitle = escapeHtml(args.subtitle ?? "");
  const accent = safeAccent(args.accent);
  const items = (args.items ?? []).slice(0, 8).map(escapeHtml);

  switch (args.template) {
    case "title":
      return shell(title, subtitle, accent, `
<div class="content" style="text-align:center">
<div style="width:84px;height:8px;border-radius:99px;background:${accent};margin:0 auto 28px"></div>
<h1 id="title" style="font-size:clamp(72px,10vw,180px);line-height:.92">${title}</h1>
${subtitle ? `<p style="margin-top:28px;font-size:clamp(28px,3vw,54px);color:#cbd5e1">${subtitle}</p>` : ""}
</div>
<script>window.__seek=(ms)=>{const p=Math.min(1,ms/1200);const el=document.getElementById("title");el.style.opacity=String(p);el.style.transform="translateY("+((1-p)*40)+"px)"}</script>`);
    case "news":
      return shell(title, subtitle, accent, `
<div class="content">
<div style="display:inline-block;padding:10px 18px;border-radius:999px;background:${accent};font-weight:800;margin-bottom:24px">NEWS</div>
<h1 style="font-size:clamp(58px,8vw,140px);line-height:.98">${title}</h1>
${subtitle ? `<p style="margin-top:22px;font-size:clamp(24px,2.5vw,42px);color:#cbd5e1">${subtitle}</p>` : ""}
<div style="margin-top:34px;display:grid;gap:12px">${items.map((item, i) => `<div style="display:flex;gap:16px;align-items:center;padding:14px 18px;border:1px solid #334155;border-radius:14px;background:#111827cc"><b style="color:${accent}">0${i + 1}</b><span>${item}</span></div>`).join("")}</div>
</div>
<script>window.__seek=(ms)=>{document.querySelectorAll(".content>div:last-child>div").forEach((el,i)=>{const p=Math.min(1,Math.max(0,(ms-i*180)/500));el.style.opacity=String(p);el.style.transform="translateX("+((1-p)*30)+"px)"})}</script>`);
    case "countdown":
      return shell(title, subtitle, accent, `
<div class="content" style="text-align:center">
<p style="text-transform:uppercase;letter-spacing:.18em;color:${accent};font-weight:800">${subtitle}</p>
<h1 id="count" style="font-size:clamp(180px,28vw,480px);line-height:.9;margin:18px 0">${title}</h1>
</div>
<script>window.__seek=(ms)=>{const p=ms/1000;const n=Math.max(1,Math.round(Number(${JSON.stringify(title)})-p));document.getElementById("count").textContent=n.toString()}</script>`);
    case "chart":
      return shell(title, subtitle, accent, `
<div class="content">
<h1 style="font-size:clamp(54px,7vw,120px)">${title}</h1>
${subtitle ? `<p style="margin-top:12px;color:#cbd5e1;font-size:clamp(24px,2vw,40px)">${subtitle}</p>` : ""}
<div id="bars" style="height:50%;min-height:280px;margin-top:36px;display:flex;gap:18px;align-items:end">${items.map((item, i) => `<div style="flex:1;height:${Math.max(20, 100 - i * 8)}%;display:flex;align-items:end;border-radius:12px 12px 4px 4px;background:${accent};opacity:.9"><span style="width:100%;padding:12px;text-align:center;font-weight:800">${item}</span></div>`).join("")}</div>
</div>
<script>window.__seek=(ms)=>{document.querySelectorAll("#bars>div").forEach((el,i)=>{const p=Math.min(1,Math.max(0,(ms-i*120)/600));el.style.transform="scaleY("+p+")";el.style.transformOrigin="bottom"})}</script>`);
    case "quote":
      return shell(title, subtitle, accent, `
<div class="content" style="border-left:12px solid ${accent};padding-left:36px">
<h1 id="quote" style="font-size:clamp(58px,8vw,140px);line-height:1.05">“${title}”</h1>
${subtitle ? `<p style="margin-top:28px;font-size:clamp(24px,2.5vw,44px);color:#cbd5e1">—— ${subtitle}</p>` : ""}
</div>
<script>window.__seek=(ms)=>{const p=Math.min(1,ms/800);document.getElementById("quote").style.opacity=String(p);document.getElementById("quote").style.transform="translateX("+((1-p)*35)+"px)"}</script>`);
  }
}
