import fs from "node:fs/promises";
import path from "node:path";
import fsSync from "node:fs";

export interface ComplianceMetadata {
  aiGenerated: boolean;
  labelText?: string;
  sourcePlatform?: string;
  sourceUrl?: string;
  model?: string;
  license?: string;
  prompt?: string;
}

export function escapeDrawtextText(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll("'", "\\'")
    .replaceAll(":", "\\:")
    .replaceAll("%", "\\%");
}

export function complianceDrawtextFilter(label: string): string {
  const text = escapeDrawtextText(label.trim().slice(0, 80));
  if (!text) return "";
  const candidates =
    process.platform === "win32"
      ? [
          "C:/Windows/Fonts/msyh.ttc",
          "C:/Windows/Fonts/msyhbd.ttc",
          "C:/Windows/Fonts/arial.ttf",
        ]
      : process.platform === "darwin"
        ? [
            "/System/Library/Fonts/PingFang.ttc",
            "/Library/Fonts/Arial Unicode.ttf",
          ]
        : [
            "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
            "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
            "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
          ];
  const fontFile = candidates.find((candidate) => fsSync.existsSync(candidate));
  let filter = `drawtext=text='${text}'`;
  if (fontFile) {
    filter += `:fontfile='${escapeDrawtextText(fontFile)}'`;
  }
  return (
    filter +
    ":x=w-tw-24:y=h-th-24:fontsize=h*0.026:" +
    "fontcolor=white:borderw=2:bordercolor=black@0.8:" +
    "box=1:boxcolor=black@0.55"
  );
}

export function buildComplianceManifest(
  outputPath: string,
  metadata: ComplianceMetadata,
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    version: 1,
    output: path.basename(outputPath),
    outputPath,
    generatedAt: new Date().toISOString(),
    aiGenerated: metadata.aiGenerated,
    labelText: metadata.labelText,
    sourcePlatform: metadata.sourcePlatform,
    sourceUrl: metadata.sourceUrl,
    model: metadata.model,
    license: metadata.license,
    prompt: metadata.prompt,
    ...extra,
  };
}

export async function writeComplianceManifest(
  outputPath: string,
  metadata: ComplianceMetadata,
  extra?: Record<string, unknown>,
): Promise<string> {
  const manifestPath = `${outputPath}.provenance.json`;
  const manifest = buildComplianceManifest(outputPath, metadata, extra);
  await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
  return manifestPath;
}
