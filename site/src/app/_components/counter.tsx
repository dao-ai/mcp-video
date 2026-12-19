"use client";

import { useState } from "react";

type CounterProps = {
  initial?: number;
  step?: number;
};

export default function Counter({ initial = 0, step = 1 }: CounterProps) {
  const [count, setCount] = useState(initial);

  return (
    <section className="flex flex-col gap-6 rounded-2xl border border-black/[.08] bg-white p-8 dark:border-white/[.145] dark:bg-[#111]">
      <div className="flex flex-col gap-1">
        <span className="text-sm font-medium text-zinc-500">客户端组件状态</span>
        <output
          aria-live="polite"
          className="text-5xl font-semibold tabular-nums tracking-tight text-black dark:text-zinc-50"
        >
          {count}
        </output>
      </div>

      <div className="flex flex-wrap gap-3">
        <button
          type="button"
          onClick={() => setCount((value) => value + step)}
          className="flex h-11 items-center justify-center rounded-full bg-foreground px-6 font-medium text-background transition-colors hover:bg-[#383838] dark:hover:bg-[#ccc]"
        >
          加 {step}
        </button>
        <button
          type="button"
          onClick={() => setCount(initial)}
          className="flex h-11 items-center justify-center rounded-full border border-solid border-black/[.08] px-6 font-medium transition-colors hover:border-transparent hover:bg-black/[.04] dark:border-white/[.145] dark:hover:bg-[#1a1a1a]"
        >
          重置
        </button>
      </div>

      <p className="text-sm text-zinc-500">
        派生值（每次渲染重算）：
        <span className="font-mono font-medium text-zinc-900 dark:text-zinc-100">
          {count * 2}
        </span>
      </p>
    </section>
  );
}
