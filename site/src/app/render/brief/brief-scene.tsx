"use client";

import { useEffect, useState } from "react";

export interface BriefSection {
  n: number;
  heading: string;
  point: string;
  detail?: string;
}

export interface BriefBlock {
  kind: "intro" | "section" | "closing";
  startSec: number;
  durationSec: number;
  n?: number;
  heading?: string;
  point?: string;
  detail?: string;
  text?: string;
}

export interface BriefData {
  date: string;
  title: string;
  lead: string;
  sections: BriefSection[];
  closing: string;
  disclaimer: string;
  durationSec: number;
  blocks?: BriefBlock[];
}

// 没有旁白数据时的兜底节奏（纯字卡版）
const FALLBACK_INTRO = 5.2;
const FALLBACK_SECTION = 5.2;
const FALLBACK_CLOSING = 6.4;

const clamp = (v: number, min = 0, max = 1) => Math.min(max, Math.max(min, v));
const easeOut = (v: number) => 1 - Math.pow(1 - clamp(v), 3);

function buildBlocks(data: BriefData): BriefBlock[] {
  if (data.blocks?.length) return data.blocks;
  const blocks: BriefBlock[] = [{ kind: "intro", startSec: 0, durationSec: FALLBACK_INTRO }];
  let cursor = FALLBACK_INTRO;
  for (const s of data.sections ?? []) {
    blocks.push({ kind: "section", startSec: cursor, durationSec: FALLBACK_SECTION, ...s });
    cursor += FALLBACK_SECTION;
  }
  blocks.push({ kind: "closing", startSec: cursor, durationSec: FALLBACK_CLOSING });
  return blocks;
}

export default function BriefScene({ data }: { data: BriefData }) {
  const blocks = buildBlocks(data);
  const totalSec = data.durationSec || blocks.reduce((s, b) => s + b.durationSec, 0);
  const totalMs = Math.max(6000, totalSec * 1000);
  const sectionCount = blocks.filter((b) => b.kind === "section").length;
  const [t, setT] = useState(0);

  useEffect(() => {
    let playing = true;
    let raf = 0;
    const started = performance.now();

    const seek = (ms: number) => {
      playing = false;
      cancelAnimationFrame(raf);
      setT(ms);
    };
    (window as unknown as { __seek?: (ms: number) => void }).__seek = seek;
    (window as unknown as { __meta?: { durationSec: number } }).__meta = {
      durationSec: totalMs / 1000,
    };

    const loop = (now: number) => {
      if (!playing) return;
      setT(Math.min(totalMs - 16, (now - started) % totalMs));
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);

    return () => {
      playing = false;
      cancelAnimationFrame(raf);
      delete (window as unknown as { __seek?: (ms: number) => void }).__seek;
    };
  }, [totalMs]);

  const p = t / 1000;
  const current = blocks.find((b) => p < b.startSec + b.durationSec) ?? blocks[blocks.length - 1];
  const local = clamp((p - current.startSec) / Math.max(0.2, current.durationSec));
  const enter = easeOut(clamp(local / 0.28));
  const sectionIndex = blocks.filter((b) => b.kind === "section").indexOf(current);
  const accentHue = 205 + (p / totalSec) * 120;

  return (
    <div
      className="relative h-screen w-screen overflow-hidden text-white"
      style={{
        background: `radial-gradient(130% 80% at 50% 0%, hsl(${accentHue} 65% 20%) 0%, #07070d 58%, #04040a 100%)`,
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

      <div className="absolute inset-x-0 top-0 flex items-center justify-between px-20 pt-16">
        <div className="flex items-center gap-5">
          <div
            className="h-4 w-4 rounded-sm"
            style={{
              background: `hsl(${accentHue} 90% 62%)`,
              boxShadow: `0 0 24px hsl(${accentHue} 90% 60% / .8)`,
            }}
          />
          <span className="text-[24px] tracking-[0.42em] text-white/55">机枢漫笔</span>
        </div>
        <span className="text-[24px] tabular-nums tracking-[0.2em] text-white/45">{data.date}</span>
      </div>

      <div className="absolute inset-x-0 top-0 bottom-[210px] flex flex-col justify-center px-20">
        {current.kind === "intro" && (
          <>
            <div
              className="text-[26px] tracking-[0.4em]"
              style={{ opacity: enter, color: `hsl(${accentHue} 90% 74%)` }}
            >
              AI 每日要闻
            </div>
            <h1
              className="mt-8 text-[84px] font-bold leading-[1.16] tracking-tight"
              style={{ opacity: enter, transform: `translateY(${(1 - enter) * 44}px)` }}
            >
              {data.title}
            </h1>
            <div
              className="mt-10 h-[3px] w-28"
              style={{ background: `hsl(${accentHue} 90% 62%)`, opacity: enter }}
            />
            <p className="mt-9 max-w-[900px] text-[34px] leading-[1.7] text-white/62" style={{ opacity: enter }}>
              {data.lead}
            </p>
            <div
              className="mt-12 flex items-center gap-4 text-[26px] text-white/40"
              style={{ opacity: clamp((local - 0.25) / 0.4) }}
            >
              <span>今日 {sectionCount} 条要闻</span>
              <span className="text-white/20">·</span>
              <span className="tabular-nums">{Math.round(totalSec)} 秒听完</span>
            </div>
          </>
        )}

        {current.kind === "section" && (
          <>
            <div className="flex items-baseline gap-6" style={{ opacity: enter }}>
              <span
                className="text-[132px] font-black leading-none tabular-nums"
                style={{ color: `hsl(${accentHue} 90% 62% / ${0.28 + 0.72 * enter})` }}
              >
                {String(Math.max(1, sectionIndex + 1)).padStart(2, "0")}
              </span>
              <span className="text-[26px] tracking-[0.3em] text-white/45">
                /{String(sectionCount).padStart(2, "0")}
              </span>
            </div>
            <h2
              className="mt-8 text-[70px] font-bold leading-[1.24]"
              style={{ opacity: enter, transform: `translateY(${(1 - enter) * 36}px)` }}
            >
              {current.heading}
            </h2>
            <div
              className="mt-9 h-[3px] w-24"
              style={{ background: `hsl(${accentHue} 90% 62% / .9)`, opacity: enter }}
            />
            <p
              className="mt-8 text-[44px] font-semibold leading-[1.5]"
              style={{
                opacity: clamp((local - 0.08) / 0.2),
                transform: `translateY(${(1 - clamp((local - 0.08) / 0.2)) * 24}px)`,
              }}
            >
              {current.point}
            </p>
            {current.detail && (
              <p
                className="mt-6 text-[34px] leading-[1.68] text-white/58"
                style={{
                  opacity: clamp((local - 0.18) / 0.2),
                  transform: `translateY(${(1 - clamp((local - 0.18) / 0.2)) * 20}px)`,
                }}
              >
                {current.detail}
              </p>
            )}
          </>
        )}

        {current.kind === "closing" && (
          <>
            <div className="text-[26px] tracking-[0.4em] text-white/45" style={{ opacity: enter }}>
              一句判断
            </div>
            <p
              className="mt-10 text-[48px] font-semibold leading-[1.55]"
              style={{ opacity: enter, transform: `translateY(${(1 - enter) * 36}px)` }}
            >
              {data.closing}
            </p>
            <div
              className="mt-14 flex items-center gap-5 text-[30px] text-white/60"
              style={{ opacity: clamp((local - 0.35) / 0.3) }}
            >
              <div className="h-3 w-3 rounded-full" style={{ background: `hsl(${accentHue} 90% 62%)` }} />
              关注「机枢漫笔」，每天一份 AI 硬核简报
            </div>
          </>
        )}
      </div>

      <div className="absolute inset-x-20 bottom-16">
        <div className="flex items-center gap-3">
          {Array.from({ length: sectionCount }).map((_, i) => {
            const active = current.kind === "section" && i === sectionIndex;
            const done = current.kind === "closing" || (current.kind === "section" && i < sectionIndex);
            return (
              <div
                key={i}
                className="h-[6px] flex-1 rounded-full"
                style={{
                  background: active
                    ? `hsl(${accentHue} 90% 62%)`
                    : done
                      ? "rgba(255,255,255,.42)"
                      : "rgba(255,255,255,.14)",
                }}
              />
            );
          })}
        </div>
        <div className="mt-6 flex items-end justify-between">
          <p className="max-w-[760px] text-[20px] leading-relaxed text-white/32">{data.disclaimer}</p>
          <p className="text-[20px] tabular-nums text-white/25">
            {String(Math.floor(p)).padStart(2, "0")} / {Math.round(totalSec)}s
          </p>
        </div>
      </div>
    </div>
  );
}
