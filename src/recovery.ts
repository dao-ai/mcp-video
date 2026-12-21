export type RecoverableJobStatus =
  | "queued"
  | "running"
  | "done"
  | "cancelled"
  | "error"
  | "interrupted";

export function recoverStatusAfterRestart(
  status: RecoverableJobStatus,
  outputExists: boolean,
): RecoverableJobStatus {
  if (status === "done") return "done";
  if (status === "cancelled" || status === "error") return status;
  if (status === "queued" || status === "running") {
    return outputExists ? "done" : "interrupted";
  }
  return "interrupted";
}
