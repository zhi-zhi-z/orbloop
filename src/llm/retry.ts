// =============================================================================
// LLM Retry Logic — exponential backoff on top of the one shared classifier.
//
// The classification table itself lives in ./error-classify.ts (issue #79): this
// file only adapts it to `LlmError` and drives the retry loop, so the transcript
// code, the screen copy and the attempt budget can never disagree.
// =============================================================================

import type { LlmError } from "./types.js";
import {
  classifyModelError,
  resendableKind,
  retryDelayMs,
  sameRequestRetriesOf,
} from "./error-classify.js";

/**
 * Classify an error from an LLM provider into a standardized LlmError.
 */
export function classifyError(err: unknown): LlmError {
  const facts = classifyModelError(err);
  return {
    kind: facts.kind,
    message: facts.message,
    ...(facts.status ? { statusCode: facts.status } : {}),
    retryable: resendableKind(facts.kind),
    sameRequestRetries: sameRequestRetriesOf(facts.kind),
    raw: err,
  };
}

/**
 * Sleep for ms milliseconds.
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Retry a function with exponential backoff.
 * Only retries failures whose class allows re-sending the same request.
 *
 * Returns the result on success, or throws the last LlmError on failure.
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  onRetry?: (attempt: number, delayMs: number, error: LlmError) => void,
): Promise<T> {
  // No local attempt constant: the budget comes from the classifier, so raising
  // it in one place (RETRY_POLICY) raises it everywhere.
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const classified = classifyError(err);

      if (!classified.retryable || attempt >= classified.sameRequestRetries) {
        throw classified;
      }

      const delay = retryDelayMs(classified.kind, attempt + 1);

      if (onRetry) {
        onRetry(attempt + 1, delay, classified);
      }

      await sleep(delay);
    }
  }
}
