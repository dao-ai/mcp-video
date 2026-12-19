"use client";

import { useEffect, useState } from "react";

const DURATION_MS = 6000;

const clamp = (v: number, min = 0, max = 1) => Math.min(max, Math.max(min, v));
const easeOut = (v: number) => 1 - Math.pow(1 - clamp(v), 3);

export default function RenderDemoPage() {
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

    const loop = (now: number) => {
      if (!playing) return;
      setT((now - started) % DURATION_MS);
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);

    return () => {
      playing = false;
      cancelAnimationFrame(raf);
      delete (window as unknown as { __seek?: (ms: number) => void }).__seek;
    };
  }, []);

  const p = t / DURATION_MS;
  const titleIn = easeOut(t / 900);
  const subIn = easeOut((t - 500) / 900);
  const cardIn = easeOut((t - 950) / 900);
  const barIn = clamp((t - 1400) / (DURATION_MS - 1600));
  const hue = 200 + 90 * p;
  const spin = p * 360;

  return (
    <div
      className="relative h-screen w-screen overflow-hidden text-white"
      style={{
        background: `radial-gradient(120% 90% at 50% 8%, hsl(${hue} 70% 22%) 0%, #08080d 55%, #05050a 100%)`,
      }}
    >
      {/* 网格 */}
      <div
        className="pointer-events-none absolute inset-0 opacity-[0.12]"
        style={{
          backgroundImage:
            "linear-gradient(to right, #fff 1px, transparent 1px), linear-gradient(to bottom, #fff 1px, transparent 1px)",
          backgroundSize: "72px 72px",
          maskImage: "radial-gradient(70% 60% at 50% 45%, #000 20%, transparent 80%)",
          WebkitMaskImage: "radial-gradient(70% 60% at 50% 45%, #000 20%, transparent 80%)",
        }}
      />

      {/* 顶栏 */}
      <div className="absolute inset-x-0 top-0 flex items-center justify-between px-16 pt-14 text-[22px] tracking-[0.3em] text-white/45">
        <span>NEXT.JS × MCP</span>
        <span className="tabular-nums">{(t / 1000).toFixed(2)}s</span>
      </div>

      {/* 主标题 */}
      <div className="absolute inset-x-0 top-[26%] px-16">
        <div
          className="text-[26px] font-medium tracking-[0.42em]"
          style={{ opacity: titleIn, color: `hsl(${hue} 90% 75%)` }}
        >
          页面即画布
        </div>
        <h1
          className="mt-7 text-[92px] font-bold leading-[1.08] tracking-tight"
          style={{
            opacity: titleIn,
            transform: `translateY(${(1 - titleIn) * 48}px)`,
          }}
        >
          把 Next.js 页面
          <br />
          直接渲染成视频
        </h1>
        <p
          className="mt-8 text-[34px] leading-relaxed text-white/60"
          style={{
            opacity: subIn,
            transform: `translateY(${(1 - subIn) * 32}px)`,
          }}
        >
          真实 Chrome 逐帧定位，ffmpeg 编码
        </p>
      </div>

      {/* 流程卡片 */}
      <div
        className="absolute inset-x-16 top-[66%] rounded-[32px] border border-white/10 bg-white/[0.04] p-10 backdrop-blur"
        style={{
          opacity: cardIn,
          transform: `translateY(${(1 - cardIn) * 40}px)`,
        }}
      >
        <div className="flex items-center gap-6 text-[30px]">
          {["page.tsx", "浏览器逐帧", "MP4"].map((label, i) => (
            <div key={label} className="flex items-center gap-6">
              {i > 0 && <span className="text-white/30">→</span>}
              <span
                className="rounded-full border px-7 py-3"
                style={{
                  borderColor: `hsl(${hue} 80% 60% / ${0.25 + 0.5 * cardIn})`,
                  color: `hsl(${hue} 90% 82%)`,
                }}
              >
                {label}
              </span>
            </div>
          ))}
        </div>

        <div className="mt-9 h-3 w-full overflow-hidden rounded-full bg-white/10">
          <div
            className="h-full rounded-full"
            style={{
              width: `${barIn * 100}%`,
              background: `linear-gradient(90deg, hsl(${hue} 90% 55%), hsl(${hue + 45} 95% 68%))`,
            }}
          />
        </div>
      </div>

      {/* 旋转方块 */}
      <div
        className="absolute right-24 top-[12%] h-24 w-24 rounded-2xl"
        style={{
          background: `hsl(${hue} 90% 62%)`,
          transform: `rotate(${spin}deg) scale(${0.8 + 0.2 * titleIn})`,
          boxShadow: `0 0 60px hsl(${hue} 90% 60% / 0.55)`,
        }}
      />

      {/* 底部签名 */}
      <div className="absolute inset-x-0 bottom-14 px-16 text-[24px] tracking-[0.2em] text-white/35">
        机枢漫笔 · mcp-video demo
      </div>
    </div>
  );
}
