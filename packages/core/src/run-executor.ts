import type { ApprovalDecision, ExecutionAdapter } from "@kasitek/agent-runtime";

export interface RunClaim {
  jobId: string;
  workerId: string;
  attempt: number;
}

export interface ExecuteRunOptions {
  claim?: RunClaim;
  signal?: AbortSignal;
  traceparent?: string;
}

export interface RunExecutor {
  executeRun(
    runId: string,
    executionAdapter?: ExecutionAdapter,
    options?: ExecuteRunOptions,
  ): Promise<void>;
  resumeRun(runId: string, decision: ApprovalDecision | readonly ApprovalDecision[]): Promise<void>;
  cancelRun(runId: string, reason: string): Promise<void>;
}

export class RunClaimLostError extends Error {
  constructor(runId: string) {
    super(`worker no longer owns run ${runId}`);
    this.name = "RunClaimLostError";
  }
}

export class WorkerCrashError extends Error {
  constructor(message = "simulated worker crash") {
    super(message);
    this.name = "WorkerCrashError";
  }
}
