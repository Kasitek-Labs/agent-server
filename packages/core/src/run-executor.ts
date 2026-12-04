import type { ApprovalDecision, ExecutionAdapter } from "kasitek-agent-runtime";

export interface RunExecutor {
  executeRun(runId: string, executionAdapter?: ExecutionAdapter): Promise<void>;
  resumeRun(runId: string, decision: ApprovalDecision): Promise<void>;
  cancelRun(runId: string, reason: string): Promise<void>;
}
