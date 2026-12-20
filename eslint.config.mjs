// 精简版 lint：不追求风格洁癖，只抓"会出事的"东西——未处理 Promise、
// 未使用变量、误用 any/float 比较那种。风格交给 tsc 和 code review。
import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "dist/**",
      ".test-build/**",
      "site/**",
      "node_modules/**",
      "renders/**",
      "examples/**/node_modules/**",
      // 这些是手跑的 .mjs 脚本，不在 tsconfig 项目里，typed lint 覆盖不到
      "**/*.mjs",
      "scripts/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        project: ["./tsconfig.json", "./tsconfig.test.json"],
        tsconfigRootDir: import.meta.dirname,
      },
      globals: { console: "readonly", process: "readonly", Buffer: "readonly" },
    },
    rules: {
      // 这些在 MCP 服务里是常态（封装第三方返回、解析 ffmpeg 输出），不必纠缠
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-unsafe-assignment": "off",
      "@typescript-eslint/no-unsafe-member-access": "off",
      "@typescript-eslint/no-unsafe-call": "off",
      "@typescript-eslint/no-unsafe-argument": "off",
      "@typescript-eslint/no-unsafe-return": "off",
      // 这个是真会咬人的：忘了 await 的 Promise 在渲染链里等于任务静默失败
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/await-thenable": "error",
      // 未使用变量（允许 _ 开头表示有意丢弃）
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrors: "none" },
      ],
      "no-empty": ["error", { allowEmptyCatch: true }],
      "prefer-const": "error",
      "no-var": "error",
      eqeqeq: ["error", "smart"],
    },
  },
  {
    files: ["test/**/*.ts"],
    rules: {
      "@typescript-eslint/no-non-null-assertion": "off",
      "@typescript-eslint/no-unnecessary-type-assertion": "off",
      // node:test 的 it()/describe() 本来就返回 Promise，不该要求 await
      "@typescript-eslint/no-floating-promises": "off",
    },
  },
);
