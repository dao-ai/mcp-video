import { Suspense } from "react";
import { connection } from "next/server";
import fs from "node:fs/promises";
import BriefScene from "./brief-scene";
import type { BriefData } from "./brief-scene";

const DATA_PATH = process.env.BRIEF_JSON || "E:\\ai\\mcp-video\\data\\brief-latest.json";

async function loadBrief(): Promise<BriefData> {
  // 每次请求都读文件，不能被静态化缓存（cacheComponents 需先声明动态边界）
  await connection();
  const raw = await fs.readFile(DATA_PATH, "utf8");
  return JSON.parse(raw) as BriefData;
}

async function Scene() {
  try {
    return <BriefScene data={await loadBrief()} />;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return (
      <div className="flex h-screen w-screen items-center justify-center bg-zinc-950 p-16 text-center text-zinc-300">
        <div>
          <p className="text-4xl font-semibold">缺少日报数据</p>
          <p className="mt-6 text-2xl leading-relaxed">
            先跑{" "}
            <code className="rounded bg-zinc-800 px-3 py-1">node scripts/brief-json.mjs</code>
          </p>
          <p className="mt-4 break-all text-lg text-zinc-500">{DATA_PATH}</p>
          <p className="mt-2 text-lg text-zinc-600">{message}</p>
        </div>
      </div>
    );
  }
}

export default function BriefVideoPage() {
  return (
    <Suspense fallback={<div className="h-screen w-screen bg-zinc-950" />}>
      <Scene />
    </Suspense>
  );
}
