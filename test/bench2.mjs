import { captureFrames } from "../dist/render.js";
import path from "node:path";
import os from "node:os";

for (const workers of [1, 2, 3]) {
  const t0 = Date.now();
  const res = await captureFrames({
    url: "http://localhost:3000/render/demo",
    width: 1080,
    height: 1920,
    durationSec: 2,
    fps: 30,
    workers,
    framesDir: path.join(os.tmpdir(), `bench2-${workers}`),
  });
  console.log(`workers=${workers}: ${res.frames} 帧 / ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}
