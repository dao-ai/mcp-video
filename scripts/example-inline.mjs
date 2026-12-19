// 出示例片：渲染 examples/inline-motion.html（不依赖 Next.js 站点）
import { spawnSync } from "node:child_process";
import path from "node:path";

const page = "file:///" + path.resolve("examples", "inline-motion.html").replace(/\\/g, "/");
const r = spawnSync(
  process.execPath,
  ["dist/index.js", "render", "--page", page, "--duration", "3", "--fps", "30", "--size", "vertical", "--name", "example-inline"],
  { stdio: "inherit" },
);
process.exit(r.status ?? 1);
