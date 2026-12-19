import { Suspense } from "react";
import { connection } from "next/server";
import fs from "node:fs/promises";

const DATA_PATH = process.env.BRIEF_JSON || "E:\\ai\\mcp-video\\data\\brief-latest.json";
const ACCENT_HUE = 205;

interface Section {
  n: number;
  heading: string;
  point: string;
}

interface CoverData {
  date: string;
  title: string;
  lead: string;
  sections: Section[];
  closing: string;
  durationSec: number;
  disclaimer: string;
}

async function loadBrief(): Promise<CoverData> {
  await connection();
  const raw = await fs.readFile(DATA_PATH, "utf8");
  return JSON.parse(raw) as CoverData;
}

/** 封面：静态一屏，不出动画，供 `still` 直接截图（1080x1920） */
async function Cover() {
  const data = await loadBrief();
  const list = (data.sections ?? []).slice(0, 5);
  const totalSec = Math.round(data.durationSec || 0);
  // 导语在数据侧是截断过的（带省略号），封面不用它，用标题 + 清单撑版面
  return (
    <div
      className="relative h-screen w-screen overflow-hidden text-white"
      style={{
        background: `radial-gradient(130% 80% at 50% 0%, hsl(${ACCENT_HUE} 65% 20%) 0%, #07070d 58%, #04040a 100%)`,
        fontFeatureSettings: '"palt"',
      }}
    >
      <div
        className="pointer-events-none absolute inset-0 opacity-[0.10]"
        style={{
          backgroundImage:
            "linear-gradient(to right, #fff 1px, transparent 1px), linear-gradient(to bottom, #fff 1px, transparent 1px)",
          backgroundSize: "78px 78px",
        }}
      />
      <div
        className="pointer-events-none absolute -left-40 top-[-180px] h-[620px] w-[620px] rounded-full opacity-30 blur-[120px]"
        style={{ background: `hsl(${ACCENT_HUE} 90% 45%)` }}
      />

      <div className="absolute inset-x-0 top-0 flex items-center justify-between px-20 pt-16">
        <div className="flex items-center gap-5">
          <div
            className="h-4 w-4 rounded-sm"
            style={{ background: `hsl(${ACCENT_HUE} 90% 62%)`, boxShadow: `0 0 24px hsl(${ACCENT_HUE} 90% 60% / .8)` }}
          />
          <span className="text-[24px] tracking-[0.42em] text-white/55">机枢漫笔</span>
        </div>
        <span className="text-[24px] tabular-nums tracking-[0.2em] text-white/45">{data.date}</span>
      </div>

      <div className="absolute inset-0 flex flex-col px-20 pb-[170px] pt-[210px]">
        <div className="text-[26px] tracking-[0.4em]" style={{ color: `hsl(${ACCENT_HUE} 90% 74%)` }}>
          AI 每日要闻
        </div>
        <h1 className="mt-8 text-[92px] font-bold leading-[1.14] tracking-tight">{data.title}</h1>
        <div className="mt-10 h-[3px] w-28" style={{ background: `hsl(${ACCENT_HUE} 90% 62%)` }} />
        <p className="mt-9 max-w-[880px] text-[32px] leading-[1.6] text-white/55">
          {data.lead.replace(/[…\s]+$/, "")}
        </p>

        <div className="mt-14">
          {list.map((s) => (
            <div key={s.n} className="mb-9 flex items-start gap-6">
              <span
                className="mt-1 w-[54px] shrink-0 text-[34px] font-black leading-none tabular-nums"
                style={{ color: `hsl(${ACCENT_HUE} 90% 66%)` }}
              >
                {String(s.n).padStart(2, "0")}
              </span>
              <p className="text-[34px] font-semibold leading-[1.42] text-white/88">{s.heading}</p>
            </div>
          ))}
        </div>

        {data.closing && (
          <div className="mt-16 border-l-4 pl-8" style={{ borderColor: `hsl(${ACCENT_HUE} 90% 62% / .7)` }}>
            <p className="text-[22px] tracking-[0.32em] text-white/35">一句判断</p>
            <p className="mt-4 text-[32px] font-semibold leading-[1.6] text-white/80">
              {data.closing.replace(/[…\s]+$/, "")}
            </p>
          </div>
        )}
      </div>

      <div className="absolute inset-x-0 bottom-0 px-20 pb-16">
        <div className="mb-6 h-px w-full bg-white/10" />
        <div className="flex items-end justify-between gap-8">
          <div>
            <p className="text-[28px] font-semibold text-white/70">
              今日 {list.length} 条要闻 · {totalSec} 秒听完
            </p>
            <p className="mt-3 max-w-[780px] text-[19px] leading-relaxed text-white/30">{data.disclaimer}</p>
          </div>
          <span className="text-[22px] tracking-[0.3em] text-white/25">机枢日报</span>
        </div>
      </div>
    </div>
  );
}

export default function CoverPage() {
  return (
    <Suspense fallback={<div className="h-screen w-screen bg-zinc-950" />}>
      <Cover />
    </Suspense>
  );
}
