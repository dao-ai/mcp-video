export interface RenderEstimateInput {
  width: number;
  height: number;
  durationSec: number;
  fps: number;
  copies?: number;
  keepFrames?: boolean;
  transparent?: boolean;
}

export interface RenderEstimate {
  frames: number;
  estimatedOutputBytes: number;
  estimatedFrameBytes: number;
  estimatedTempBytes: number;
  estimatedDiskBytes: number;
  estimatedSeconds: number;
}

export function estimateRender(input: RenderEstimateInput): RenderEstimate {
  const duration = Math.max(0, input.durationSec);
  const fps = Math.max(1, input.fps);
  const copies = Math.max(1, input.copies ?? 1);
  const framesPerCopy = Math.ceil(duration * fps);
  const frames = framesPerCopy * copies;
  const pixels = input.width * input.height;

  const mbps = input.transparent ? 12 : pixels >= 1920 * 1080 ? 8 : 5;
  const estimatedOutputBytes = Math.ceil(
    (mbps * 1024 ** 2 / 8) * duration * copies,
  );
  const frameBytesPerFrame = input.transparent
    ? pixels * 4
    : pixels * 0.18;
  const estimatedFrameBytes = input.keepFrames
    ? Math.ceil(frames * frameBytesPerFrame)
    : 0;
  const estimatedTempBytes = Math.ceil(
    frames * frameBytesPerFrame * (input.keepFrames ? 1 : 0.12),
  );
  const estimatedDiskBytes =
    estimatedOutputBytes + estimatedFrameBytes + estimatedTempBytes;
  // 单帧渲染耗时与像素数正相关：以 1080p 为基准 0.09 秒/帧，高分辨率按比例放大。
  // 1.5 为安全系数——逐帧截图 + 编码存在固定开销，宁可高估也不要低估预算。
  // 非法尺寸（pixels<=0）时按 1080p 基准兜底，避免估算为 0。
  const pixelScale = pixels > 0 ? pixels / (1920 * 1080) : 1;
  const estimatedSeconds = Math.ceil(
    framesPerCopy * pixelScale * 0.09 * 1.5 * copies,
  );

  return {
    frames,
    estimatedOutputBytes,
    estimatedFrameBytes,
    estimatedTempBytes,
    estimatedDiskBytes,
    estimatedSeconds,
  };
}

export function resolveBudget(env = process.env): {
  maxBytes: number;
  maxSeconds: number;
} {
  const parse = (value: string | undefined, fallback = 0) => {
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? number : fallback;
  };
  return {
    maxBytes: parse(env.VIDEO_MCP_BUDGET_BYTES),
    maxSeconds: parse(env.VIDEO_MCP_BUDGET_SECONDS),
  };
}
