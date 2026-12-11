import type { WorkflowContext } from "./context.js";
import type { Duration } from "./duration.js";
import { parseDuration } from "./duration.js";
import type { RetryPolicy } from "./types.js";
import { DEFAULT_RETRY } from "./types.js";

export interface WorkflowOptions {
  name: string;
  /** Default retry policy for this workflow's steps; individual steps can override it. */
  retry?: Partial<RetryPolicy>;
  /** Default time a single attempt of a step may run before it is aborted and retried. */
  stepTimeout?: Duration;
}

export interface WorkflowDefinition<I, O> {
  readonly name: string;
  readonly retry: RetryPolicy;
  /** `stepTimeout` in milliseconds, if set. */
  readonly stepTimeoutMs?: number;
  readonly fn: (ctx: WorkflowContext, input: I) => Promise<O>;
}

/** Any workflow, for APIs that accept a mixed list of them. */
export type AnyWorkflow = WorkflowDefinition<never, unknown>;

export function workflow<I, O>(
  options: WorkflowOptions | string,
  fn: (ctx: WorkflowContext, input: I) => Promise<O>,
): WorkflowDefinition<I, O> {
  const opts = typeof options === "string" ? { name: options } : options;
  const stepTimeout = "stepTimeout" in opts ? opts.stepTimeout : undefined;
  return {
    name: opts.name,
    retry: { ...DEFAULT_RETRY, ...("retry" in opts ? opts.retry : undefined) },
    ...(stepTimeout === undefined ? {} : { stepTimeoutMs: parseDuration(stepTimeout) }),
    fn,
  };
}
