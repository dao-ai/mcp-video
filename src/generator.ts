import fs from "node:fs/promises";
import path from "node:path";
import { fetchValidated } from "./media.js";

export interface GenerationProviderConfig {
  name: "custom" | "kling" | "jimeng";
  submitUrl: string;
  statusUrlTemplate: string;
  apiKey?: string;
  authHeader?: string;
  allowPrivate?: boolean;
}

export interface GenerationJob {
  id: string;
  provider: string;
  status: "queued" | "running" | "done" | "error";
  prompt: string;
  createdAt: number;
  updatedAt: number;
  statusUrl?: string;
  assets: string[];
  error?: string;
  rawStatus?: string;
}

export interface SubmitGenerationInput {
  prompt: string;
  seconds?: number;
  aspectRatio?: "vertical" | "square" | "landscape";
  negativePrompt?: string;
  imageUrl?: string;
}

function readEnvConfig(providerName: GenerationProviderConfig["name"]): GenerationProviderConfig {
  const submitUrl = process.env.VIDEO_MCP_GENERATOR_URL;
  if (!submitUrl) {
    throw new Error(
      "未配置生成服务。请设置 VIDEO_MCP_GENERATOR_URL，并可选设置 VIDEO_MCP_GENERATOR_STATUS_URL、VIDEO_MCP_GENERATOR_API_KEY。",
    );
  }
  return {
    name: providerName,
    submitUrl,
    statusUrlTemplate:
      process.env.VIDEO_MCP_GENERATOR_STATUS_URL ??
      `${submitUrl.replace(/\/$/, "")}/{taskId}`,
    apiKey: process.env.VIDEO_MCP_GENERATOR_API_KEY,
    authHeader: process.env.VIDEO_MCP_GENERATOR_AUTH_HEADER ?? "Authorization",
    allowPrivate: process.env.VIDEO_MCP_GENERATOR_ALLOW_PRIVATE === "1",
  };
}

function headers(config: GenerationProviderConfig): Record<string, string> {
  const result: Record<string, string> = { "content-type": "application/json" };
  if (config.apiKey) {
    result[config.authHeader ?? "Authorization"] =
      config.authHeader?.toLowerCase() === "authorization"
        ? `Bearer ${config.apiKey}`
        : config.apiKey;
  }
  return result;
}

export function extractTaskId(payload: Record<string, unknown>): string | undefined {
  for (const key of ["taskId", "task_id", "id", "jobId", "job_id"]) {
    if (typeof payload[key] === "string" && payload[key]) return payload[key];
  }
  if (payload.data && typeof payload.data === "object") {
    return extractTaskId(payload.data as Record<string, unknown>);
  }
  return undefined;
}

export function normalizeStatus(payload: Record<string, unknown>): {
  status: GenerationJob["status"];
  rawStatus?: string;
  assets: string[];
  error?: string;
} {
  const raw =
    typeof payload.status === "string"
      ? payload.status
      : typeof payload.state === "string"
        ? payload.state
        : typeof payload.task_status === "string"
          ? payload.task_status
          : undefined;
  const normalized = raw?.toLowerCase().replace(/[_-]/g, "");
  const assets: string[] = [];
  const scan = (value: unknown): void => {
    if (typeof value === "string" && /^https?:\/\//i.test(value)) assets.push(value);
    if (Array.isArray(value)) value.forEach(scan);
    if (value && typeof value === "object") Object.values(value).forEach(scan);
  };
  scan(payload.output);
  scan(payload.outputs);
  scan(payload.result);
  scan(payload.data);
  const unique = [...new Set(assets)];

  if (["completed", "succeeded", "success", "done", "finished"].includes(normalized ?? "")) {
    return { status: "done", rawStatus: raw, assets: unique };
  }
  if (["failed", "failure", "error", "cancelled", "canceled"].includes(normalized ?? "")) {
    return {
      status: "error",
      rawStatus: raw,
      assets: unique,
      error:
        typeof payload.error === "string"
          ? payload.error
          : typeof payload.message === "string"
            ? payload.message
            : `生成任务状态：${raw ?? "error"}`,
    };
  }
  return { status: normalized ? "running" : "queued", rawStatus: raw, assets: unique };
}

export async function submitGeneration(
  providerName: GenerationProviderConfig["name"],
  input: SubmitGenerationInput,
): Promise<{ taskId: string; statusUrl?: string; config: GenerationProviderConfig }> {
  const config = readEnvConfig(providerName);
  const response = await fetchValidated(config.submitUrl, {
    method: "POST",
    headers: headers(config),
    body: JSON.stringify({
      prompt: input.prompt,
      duration: input.seconds,
      seconds: input.seconds,
      aspect_ratio:
        input.aspectRatio === "vertical"
          ? "9:16"
          : input.aspectRatio === "square"
            ? "1:1"
            : input.aspectRatio === "landscape"
              ? "16:9"
              : undefined,
      negative_prompt: input.negativePrompt,
      image_url: input.imageUrl,
    }),
    signal: AbortSignal.timeout(60_000),
  }, { allowPrivate: config.allowPrivate });
  if (!response.ok) {
    throw new Error(`生成任务提交失败：HTTP ${response.status}`);
  }
  const payload = await response.json() as Record<string, unknown>;
  const taskId = extractTaskId(payload);
  if (!taskId) throw new Error("生成服务响应中没有 taskId");
  const statusUrl = config.statusUrlTemplate.replace("{taskId}", encodeURIComponent(taskId));
  return { taskId, statusUrl, config };
}

export async function pollGeneration(
  config: GenerationProviderConfig,
  statusUrl: string,
): Promise<ReturnType<typeof normalizeStatus>> {
  const response = await fetchValidated(statusUrl, {
    headers: headers(config),
    signal: AbortSignal.timeout(60_000),
  }, { allowPrivate: config.allowPrivate });
  if (!response.ok) throw new Error(`生成任务查询失败：HTTP ${response.status}`);
  return normalizeStatus(await response.json() as Record<string, unknown>);
}

export function generationJobsDir(workDir: string): string {
  return path.join(workDir, "generations");
}

export async function persistGenerationJob(dir: string, job: GenerationJob): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `${job.id}.json`), JSON.stringify(job, null, 2), "utf8");
}

export async function loadGenerationJob(dir: string, id: string): Promise<GenerationJob | undefined> {
  try {
    return JSON.parse(await fs.readFile(path.join(dir, `${id}.json`), "utf8")) as GenerationJob;
  } catch {
    return undefined;
  }
}
