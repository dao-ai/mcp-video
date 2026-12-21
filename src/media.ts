import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { lookup } from "node:dns/promises";

export type MediaAssetFit = "cover" | "contain";

export function mediaAssetKind(filePath: string): "image" | "video" | undefined {
  switch (path.extname(filePath).toLowerCase()) {
    case ".png":
    case ".jpg":
    case ".jpeg":
    case ".webp":
    case ".gif":
      return "image";
    case ".mp4":
    case ".webm":
    case ".mov":
    case ".mkv":
      return "video";
    default:
      return undefined;
  }
}

export function mediaAssetHtml(
  filePath: string,
  fit: MediaAssetFit = "cover",
): string {
  const kind = mediaAssetKind(filePath);
  if (!kind) throw new Error(`不支持的素材格式：${path.extname(filePath) || "无扩展名"}`);
  const uri = pathToFileURL(path.resolve(filePath)).href;
  const objectFit = fit === "contain" ? "contain" : "cover";

  if (kind === "image") {
    return `<!doctype html><html><body style="margin:0;width:100vw;height:100vh;background:#090b10;overflow:hidden">
<img id="asset" src="${uri}" style="width:100%;height:100%;object-fit:${objectFit}">
<script>
window.__seek=(ms)=>{const el=document.getElementById("asset");el.style.opacity=String(Math.min(1,ms/400));};
</script></body></html>`;
  }

  return `<!doctype html><html><body style="margin:0;width:100vw;height:100vh;background:#090b10;overflow:hidden">
<video id="asset" src="${uri}" muted autoplay playsinline style="width:100%;height:100%;object-fit:${objectFit}"></video>
<script>
window.__seek=(ms)=>{const v=document.getElementById("asset");v.pause();try{v.currentTime=ms/1000}catch(e){}};
</script></body></html>`;
}

export async function resolveMediaAsset(
  filePath: string,
  fit: MediaAssetFit = "cover",
): Promise<{ html: string; kind: "image" | "video" }> {
  const kind = mediaAssetKind(filePath);
  if (!kind) throw new Error(`不支持的素材格式：${path.extname(filePath) || "无扩展名"}`);
  await fs.access(path.resolve(filePath));
  return { html: mediaAssetHtml(filePath, fit), kind };
}

export function isPrivateAddress(address: string): boolean {
  const normalized = address.toLowerCase();
  if (normalized === "::1" || normalized === "0:0:0:0:0:0:0:1") return true;
  if (normalized.startsWith("::ffff:")) return isPrivateAddress(normalized.slice(7));
  if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true;
  if (normalized.startsWith("fe8") || normalized.startsWith("fe9") ||
      normalized.startsWith("fea") || normalized.startsWith("feb")) return true;
  const octets = normalized.split(".").map((part) => Number(part));
  if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false;
  }
  const [a, b] = octets;
  return (
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 0)
  );
}

export function isPrivateAssetHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
    return true;
  }
  return isPrivateAddress(host);
}

export async function validateAssetUrl(
  rawUrl: string,
  allowPrivate = false,
): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("素材 URL 格式不合法");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("素材 URL 只支持 http 或 https");
  }
  if (allowPrivate) return url;
  if (isPrivateAssetHostname(url.hostname)) {
    throw new Error(`禁止下载私网或本机地址：${url.hostname}`);
  }
  const addresses = await lookup(url.hostname, { all: true }).catch(() => []);
  if (addresses.length === 0) throw new Error(`素材主机无法解析：${url.hostname}`);
  if (addresses.some((entry) => isPrivateAddress(entry.address))) {
    throw new Error(`素材主机解析到了私网地址：${url.hostname}`);
  }
  return url;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface FetchValidatedOptions {
  allowPrivate?: boolean;
  maxRedirects?: number;
  /** 仅用于测试注入；生产环境使用全局 fetch。 */
  fetchImpl?: typeof fetch;
}

/**
 * 发起请求并手动跟随重定向。每一跳（含初始 URL）都会经过 validateAssetUrl
 * 校验，防止用公网 URL 302 跳转到 127.0.0.1 / 169.254.169.254 等私网地址绕过限制。
 */
export async function fetchValidated(
  rawUrl: string | URL,
  init: RequestInit | undefined,
  options: FetchValidatedOptions = {},
): Promise<Response> {
  const maxRedirects = options.maxRedirects ?? 5;
  const doFetch = options.fetchImpl ?? fetch;
  let url = rawUrl instanceof URL ? rawUrl : new URL(rawUrl);
  let currentInit = init;

  for (let redirects = 0; redirects <= maxRedirects; redirects += 1) {
    await validateAssetUrl(url.href, options.allowPrivate ?? false);
    const response = await doFetch(url.href, { ...currentInit, redirect: "manual" });
    if (!REDIRECT_STATUSES.has(response.status)) return response;
    const location = response.headers.get("location");
    if (!location) throw new Error("重定向响应缺少 Location 头");
    url = new URL(location, url);
    // 301/302/303 传统上把 POST 改成 GET；307/308 保留方法与主体
    if (
      response.status === 303 ||
      ((response.status === 301 || response.status === 302) &&
        currentInit?.method?.toUpperCase() === "POST")
    ) {
      currentInit = { ...currentInit, method: "GET", body: undefined };
    }
  }
  throw new Error(`重定向次数超过上限 ${maxRedirects}`);
}

export function assetExtension(contentType: string | null, rawUrl: URL): string | undefined {
  const byType: Record<string, string> = {
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "image/gif": ".gif",
    "video/mp4": ".mp4",
    "video/webm": ".webm",
    "video/quicktime": ".mov",
    "video/x-matroska": ".mkv",
  };
  const normalized = contentType?.split(";")[0].trim().toLowerCase();
  if (normalized && byType[normalized]) return byType[normalized];
  const ext = path.extname(rawUrl.pathname).toLowerCase();
  if ([".jpg", ".jpeg", ".png", ".webp", ".gif", ".mp4", ".webm", ".mov", ".mkv"].includes(ext)) {
    return ext === ".jpeg" ? ".jpg" : ext;
  }
  return undefined;
}

export async function importAsset(
  rawUrl: string,
  options: {
    outputDir: string;
    name?: string;
    maxBytes?: number;
    timeoutSec?: number;
    allowPrivate?: boolean;
  },
): Promise<{ path: string; name: string; kind: "image" | "video"; sizeBytes: number; mimeType: string }> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("素材 URL 格式不合法");
  }
  const timeoutSec = Math.min(300, Math.max(1, options.timeoutSec ?? 60));
  const response = await fetchValidated(url, {
    signal: AbortSignal.timeout(timeoutSec * 1000),
  }, { allowPrivate: options.allowPrivate });
  if (!response.ok) throw new Error(`素材下载失败：HTTP ${response.status}`);

  const contentType = response.headers.get("content-type");
  const ext = assetExtension(contentType, url);
  if (!ext) throw new Error(`不支持的素材类型：${contentType ?? "未知"}`);
  const kind = ext === ".jpg" || ext === ".png" || ext === ".webp" || ext === ".gif"
    ? "image"
    : "video";
  const maxBytes = options.maxBytes ?? 500 * 1024 * 1024;
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error(`素材超过大小上限：${contentLength} 字节，上限 ${maxBytes} 字节`);
  }

  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > maxBytes) {
    throw new Error(`素材超过大小上限：${bytes.length} 字节，上限 ${maxBytes} 字节`);
  }

  await fs.mkdir(options.outputDir, { recursive: true });
  const cleanName = ((options.name ?? path.basename(url.pathname).replace(/\.[^.]+$/, "")) || "asset")
    .replace(/[\\/:*?"<>|\s]+/g, "-")
    .replace(/^-|-$/g, "") || "asset";
  const stamp = Date.now();
  const name = `${cleanName}-${stamp}${ext}`;
  const target = path.join(options.outputDir, name);
  await fs.writeFile(target, bytes);
  return {
    path: target,
    name,
    kind,
    sizeBytes: bytes.length,
    mimeType: contentType?.split(";")[0].trim() || (kind === "image" ? "image/*" : "video/*"),
  };
}
