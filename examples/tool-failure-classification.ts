/**
 * Tool-failure attribution for SDK/agent integrations.
 *
 * Root cause: an agent harness sees every tool error as one opaque string, so it
 * cannot distinguish "the caller passed a bad argument" (fix the input) from
 * "the upstream is rate limiting" (retry with backoff) from "auth is broken"
 * (stop and ask a human). Without that distinction the retry loop either burns
 * quota on permanent errors or silently drops recoverable ones.
 *
 * This module is dependency-free and can sit between an SDK client and a
 * tool-execution harness.
 */
export type FailureKind = "transient" | "permanent" | "cancelled" | "unknown";

export interface Failure {
  kind: FailureKind;
  reason: string;
  status?: number;
  retryable: boolean;
  nextAction: "retry" | "fix-input" | "refresh-auth" | "abort" | "inspect";
}

export interface RetryOptions {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  sleep?: (ms: number) => Promise<void>;
}

export const defaultRetryOptions: RetryOptions = {
  maxAttempts: 4,
  baseDelayMs: 500,
  maxDelayMs: 8000,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** Classify an SDK error into a decision the harness can act on. */
export function classifyFailure(error: unknown): Failure {
  const err = error as { name?: string; message?: string; status?: number; statusCode?: number; code?: string };
  const status = err?.status ?? err?.statusCode;
  const reason = String(err?.message ?? error ?? "unknown error").slice(0, 300);
  const name = `${err?.name ?? ""} ${err?.code ?? ""}`.toLowerCase();

  if (name.includes("abort") || name.includes("cancel")) {
    return { kind: "cancelled", reason, status, retryable: false, nextAction: "abort" };
  }
  if (typeof status === "number") {
    if (status === 429 || status >= 500) {
      return { kind: "transient", reason, status, retryable: true, nextAction: "retry" };
    }
    if (status === 401 || status === 403) {
      return { kind: "permanent", reason, status, retryable: false, nextAction: "refresh-auth" };
    }
    if (status >= 400) {
      return { kind: "permanent", reason, status, retryable: false, nextAction: "fix-input" };
    }
  }
  if (/timeout|econnreset|socket|network|ratelimit/i.test(name)) {
    return { kind: "transient", reason, retryable: true, nextAction: "retry" };
  }
  if (/invalid|validation|badrequest|schema/i.test(name)) {
    return { kind: "permanent", reason, retryable: false, nextAction: "fix-input" };
  }
  return { kind: "unknown", reason, retryable: false, nextAction: "inspect" };
}

/** Capped exponential backoff for a 1-based attempt number. */
export function delayFor(attempt: number, opts: RetryOptions = defaultRetryOptions): number {
  if (attempt < 1) return 0;
  return Math.min(opts.baseDelayMs * 2 ** (attempt - 1), opts.maxDelayMs);
}

/** Retry only transient failures; report every classification to onFailure. */
export async function withRetry<T>(
  operation: () => Promise<T>,
  onFailure?: (failure: Failure, attempt: number) => void,
  opts: RetryOptions = defaultRetryOptions,
): Promise<T> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 1; attempt <= opts.maxAttempts; attempt++) {
    try {
      return await operation();
    } catch (error) {
      const failure = classifyFailure(error);
      onFailure?.(failure, attempt);
      if (!failure.retryable || attempt === opts.maxAttempts) {
        throw new Error(`[${failure.kind}] ${failure.nextAction}: ${failure.reason}`, { cause: error });
      }
      await sleep(delayFor(attempt, opts));
    }
  }
  throw new Error("unreachable");
}
