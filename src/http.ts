import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

export function bearerToken(reqAuthorization: string | undefined): string | undefined {
  if (!reqAuthorization) return undefined;
  const match = /^Bearer ([^\s]+)$/i.exec(reqAuthorization.trim());
  return match?.[1];
}

export function bearerAuthorized(
  reqAuthorization: string | undefined,
  expectedToken: string,
): boolean {
  const actual = bearerToken(reqAuthorization);
  if (!actual) return false;
  const actualBytes = Buffer.from(actual);
  const expectedBytes = Buffer.from(expectedToken);
  return (
    actualBytes.length === expectedBytes.length &&
    timingSafeEqual(actualBytes, expectedBytes)
  );
}

/**
 * 允许浏览器直接打开的预览链接通过 `?token=` 携带令牌，
 * 与 Authorization: Bearer 等效校验，避免手动填请求头。
 */
export function queryTokenAuthorized(
  req: IncomingMessage,
  expectedToken: string,
): boolean {
  const url = new URL(req.url ?? "/", "http://localhost");
  const actual = url.searchParams.get("token");
  if (!actual) return false;
  const actualBytes = Buffer.from(actual);
  const expectedBytes = Buffer.from(expectedToken);
  return (
    actualBytes.length === expectedBytes.length &&
    timingSafeEqual(actualBytes, expectedBytes)
  );
}

export function parseCsvList(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

export function normalizeHost(value: string): string {
  return value.trim().toLowerCase().replace(/^\[|\]$/g, "").split(":")[0] ?? "";
}

export function hostAllowed(hostHeader: string | undefined, allowedHosts: string[]): boolean {
  if (allowedHosts.length === 0) return true;
  if (!hostHeader) return false;
  const host = normalizeHost(hostHeader);
  return allowedHosts.some((allowed) =>
    normalizeHost(allowed) === host,
  );
}

export function originAllowed(origin: string | undefined, allowedOrigins: string[]): boolean {
  if (!origin) return true;
  if (allowedOrigins.length === 0) return false;
  if (allowedOrigins.includes("*")) return true;
  const normalized = origin.trim().replace(/\/$/, "");
  return allowedOrigins.some((allowed) =>
    allowed.trim().replace(/\/$/, "") === normalized,
  );
}

export function corsHeaders(
  origin: string | undefined,
  allowedOrigins: string[],
): Record<string, string> {
  if (!origin || !originAllowed(origin, allowedOrigins)) return {};
  const value = allowedOrigins.includes("*") ? "*" : origin;
  return {
    "access-control-allow-origin": value,
    "access-control-allow-headers": "authorization,content-type,accept,mcp-session-id,last-event-id",
    "access-control-allow-methods": "GET,HEAD,POST,DELETE,OPTIONS",
    "access-control-expose-headers": "mcp-session-id",
    vary: "Origin",
  };
}

export interface RateLimitBucket {
  startedAt: number;
  count: number;
}

export function rateLimitAllowed(
  buckets: Map<string, RateLimitBucket>,
  key: string,
  maxRequests: number,
  windowMs: number,
  now = Date.now(),
): boolean {
  if (maxRequests <= 0 || windowMs <= 0) return true;
  const bucket = buckets.get(key);
  if (!bucket || now - bucket.startedAt >= windowMs) {
    buckets.set(key, { startedAt: now, count: 1 });
    return true;
  }
  if (bucket.count >= maxRequests) return false;
  bucket.count += 1;
  return true;
}

export function positiveNumberEnv(
  value: string | undefined,
  fallback: number,
  min = 1,
): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
}
