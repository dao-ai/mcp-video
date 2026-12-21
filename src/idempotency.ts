import { createHash } from "node:crypto";

export interface IdempotencyIdentity {
  hash: string;
  fingerprint: string;
}

function stableFingerprint(value: unknown): string {
  const normalized = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(normalized);
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      const record = v as Record<string, unknown>;
      for (const key of Object.keys(record).sort()) {
        if (key === "idempotencyKey" || key === "waitSec") continue;
        out[key] = normalized(record[key]);
      }
      return out;
    }
    return v;
  };
  return createHash("sha256").update(JSON.stringify(normalized(value))).digest("hex");
}

export function idempotencyIdentity(
  toolName: "render_video" | "render_storyboard",
  args: Record<string, unknown>,
  extra: { requestId?: string | number } | undefined,
): IdempotencyIdentity | undefined {
  const explicit = args.idempotencyKey;
  const clientKey =
    typeof explicit === "string" && explicit.length > 0
      ? explicit
      : extra?.requestId !== undefined
        ? String(extra.requestId)
        : undefined;
  if (!clientKey) return undefined;
  return {
    hash: createHash("sha256").update(`${toolName}:${clientKey}`).digest("hex"),
    fingerprint: stableFingerprint(args),
  };
}
