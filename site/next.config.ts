import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  /* config options here */
  cacheComponents: true,
  partialPrefetching: true,
  experimental: {
    // 把 dev server 的能力（路由表、编译问题、日志）通过 /_next/mcp 暴露出来，
    // 供外部 agent / mcp-video 的编译预检查询（只影响 dev，不影响 build 产物）。
    mcpServer: true,
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
