import path from "node:path";

export interface DouyinPublishArgs {
  packDir?: string;
  checkLogin?: boolean;
  publish?: boolean;
}

export function buildDouyinPublishArgs(args: DouyinPublishArgs): string[] {
  if (args.checkLogin) return ["--check"];
  if (!args.packDir) throw new Error("发布需要 packDir");
  const out = ["--from-pack", path.resolve(args.packDir)];
  if (args.publish) out.push("--click-publish");
  return out;
}
