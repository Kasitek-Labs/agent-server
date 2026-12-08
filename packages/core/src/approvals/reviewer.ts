import type {
  ApprovalPolicy,
  ApprovalReviewer,
  ToolApprovalRequest,
} from "@kasitek/agent-runtime";

/**
 * High-risk substrings that must never be auto-approved. A policy rule can
 * still allow them explicitly, but the default reviewer will ask.
 */
const SENSITIVE_PATTERN =
  /(delete|remove|revoke|purge|drop|payment|refund|transfer|charge|invoice|permission|role|secret|credential|api_key|admin|tenant|billing)/i;

export interface ApprovalClassifier {
  classify(request: ToolApprovalRequest): Promise<unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function createRuleBasedReviewer(): ApprovalReviewer {
  return {
    async review(request) {
      if (request.risk === "read") {
        return {
          action: "allow",
          reason: "Read-only tool auto-approved by rules.",
        };
      }
      if (request.risk === "write" && !SENSITIVE_PATTERN.test(request.toolName)) {
        return {
          action: "allow",
          reason: "Low-risk write auto-approved by rules.",
        };
      }
      return {
        action: "ask",
        reason: `Auto-review requires a human for ${request.risk} tool "${request.toolName}".`,
      };
    },
  };
}

export function createClassifierReviewer(
  classifier: ApprovalClassifier,
): ApprovalReviewer {
  return {
    async review(request) {
      let result: unknown;
      try {
        result = await classifier.classify(request);
      } catch {
        return { action: "ask", reason: "Classifier failed; falling back to a human." };
      }
      if (!isRecord(result)) {
        return { action: "ask", reason: "Classifier returned an invalid decision." };
      }
      if (result.action !== "allow" && result.action !== "ask") {
        return {
          action: "ask",
          reason: "Classifier may only allow or ask; hard deny stays with policy.",
        };
      }
      if (typeof result.reason !== "string" || result.reason.length === 0) {
        return { action: "ask", reason: "Classifier returned no reason." };
      }
      if (result.action === "ask") {
        return { action: "ask", reason: result.reason };
      }
      return { action: "allow", reason: result.reason };
    },
  };
}

export function createApprovalReviewer(options: {
  policy?: ApprovalPolicy;
  classifier?: ApprovalClassifier;
} = {}): ApprovalReviewer {
  const wantsClassifier =
    options.policy?.autoReview?.reviewer === "classifier" && options.classifier !== undefined;
  if (wantsClassifier && options.classifier) {
    return createClassifierReviewer(options.classifier);
  }
  return createRuleBasedReviewer();
}
