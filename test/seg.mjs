import { captureFrames, encodeFrames, concatSegments, probeVideo } from "../dist/render.js";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const dir = path.join(os.tmpdir(), `segtest-${Date.now()}`);
await fs.rm(dir, { recursive: true, force: true });
await fs.mkdir(dir, { recursive: true });

const segs = [];
for (const [i, audio] of [[0, path.resolve("test/Assets/tone.mp3")], [1, undefined]]) {
  const framesDir = path.join(dir, `f${i}`);
  const cap = await captureFrames({
    url: "http://localhost:3000/render/demo",
    width: 1080,
    height: 1080,
    durationSec: 2,
    fps: 24,
    framesDir,
  });
  const out = path.join(dir, `s${i}.mp4`);
  await encodeFrames({
    framesDir,
    ext: cap.ext,
    fps: 24,
    outputPath: out,
    audioPath: audio,
    silenceSec: audio ? undefined : 2,
    trimSec: 2,
  });
  segs.push(out);
  const d = execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", out]).toString().trim();
  console.log(`seg${i} (${audio ? "音轨" : "静音"}) 时长 ${d}s`);
}

const concatOut = path.join(dir, "concat.mp4");
await concatSegments({ segments: segs, listPath: path.join(dir, "list.txt"), outputPath: concatOut });
const d2 = execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", concatOut]).toString().trim();
console.log(`拼接后 ${d2}s`, await probeVideo(concatOut));
