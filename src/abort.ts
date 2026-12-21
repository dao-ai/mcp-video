/**
 * 把外部取消信号转接到内部的 AbortController。
 *
 * MCP Task 的取消由 SDK 写入 taskStore，handler 感知后 abort 自己持有的
 * controller；这个 controller 再转接给渲染链路的 controller，才能真正关掉
 * 浏览器、杀掉 ffmpeg、清理帧序列。
 *
 * @returns 解除监听的函数；内部 controller 收尾后调用，避免信号源长期持有引用。
 */
export function forwardAbort(
  external: AbortSignal | undefined,
  internal: AbortController,
): () => void {
  if (!external) return () => undefined;
  if (external.aborted) {
    internal.abort();
    return () => undefined;
  }
  const onAbort = () => internal.abort();
  external.addEventListener("abort", onAbort, { once: true });
  return () => external.removeEventListener("abort", onAbort);
}
