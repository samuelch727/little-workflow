import type { RequestOptions, Transport } from "../http.js";

/** Augmented by `littledb pull --types` with each workflow slug's output type. */
export interface HostedWorkflowOutputs {}

export type HostedWorkflowOutput<Slug extends string> =
  Slug extends keyof HostedWorkflowOutputs ? HostedWorkflowOutputs[Slug] : unknown;

export type HostedWorkflowApproval = {
  readonly id: string;
  readonly stepPath: string;
  readonly requestedAt: string;
  readonly message?: string;
  readonly show?: unknown;
} & (
  | { readonly status: "pending" }
  | { readonly status: "approved" | "rejected"; readonly decidedBy: string; readonly decidedAt: string; readonly note?: string }
);

export type HostedWorkflowRun<Output = unknown> = {
  readonly runId: string;
  readonly approval?: HostedWorkflowApproval;
  readonly wait?: { readonly kind: "time"; readonly until: string };
} & (
  | { readonly status: "completed"; readonly output: Output }
  | { readonly status: "failed"; readonly error?: { readonly code: string; readonly message: string }; readonly output?: never }
  | { readonly status: "running" | "waiting" | "cancelled"; readonly output?: never }
);

export type HostedWorkflowRunOptions = RequestOptions & {
  /** Seconds to wait for a result before returning the run id. */
  readonly wait?: number;
  readonly idempotencyKey?: string;
  readonly branch?: string;
};

export type LittleDBWorkflows = {
  run<Slug extends string>(slug: Slug, input: unknown, options?: HostedWorkflowRunOptions): Promise<HostedWorkflowRun<HostedWorkflowOutput<Slug>>>;
  get<Slug extends string>(slug: Slug, runId: string, options?: RequestOptions): Promise<HostedWorkflowRun<HostedWorkflowOutput<Slug>>>;
  /** Open the event response body. Cancel the reader or abort the signal to disconnect. */
  events(slug: string, runId: string, options?: RequestOptions): Promise<ReadableStream<Uint8Array>>;
  cancel(slug: string, runId: string, options?: RequestOptions): Promise<unknown>;
};

function runsPath(slug: string): string {
  if (slug.length === 0 || slug === "." || slug === "..") throw new TypeError("Invalid workflow slug.");
  return `/workflows/${encodeURIComponent(slug)}/runs`;
}

function runPath(slug: string, runId: string): string {
  if (runId.length === 0 || runId === "." || runId === "..") throw new TypeError("Invalid workflow run id.");
  return `${runsPath(slug)}/${encodeURIComponent(runId)}`;
}

export function createHostedWorkflows(transport: Transport): LittleDBWorkflows {
  return {
    async run(slug, input, { wait, idempotencyKey, branch, timeoutMs, signal } = {}) {
      if (wait !== undefined && (!Number.isFinite(wait) || wait < 0)) {
        throw new TypeError("Workflow wait must be a non-negative number of seconds.");
      }
      // Allow for the server wait in addition to the normal request overhead.
      const requestTimeout = timeoutMs ?? (wait === undefined ? undefined : Math.ceil(wait * 1_000) + 10_000);
      const path = runsPath(slug);
      let status = 0;
      const reply = await transport.request<HostedWorkflowRun<HostedWorkflowOutput<typeof slug>> | { readonly runId: string }>(
        "POST", path, { input, wait, idempotencyKey, branch },
        {
          ...(requestTimeout === undefined ? {} : { timeoutMs: requestTimeout }),
          ...(signal === undefined ? {} : { signal }),
        },
        (code) => { status = code; },
      );
      return status === 202 && reply && !("status" in reply)
        ? { runId: reply.runId, status: "running" }
        : reply as HostedWorkflowRun<HostedWorkflowOutput<typeof slug>>;
    },
    get(slug, runId, options) {
      return transport.request("GET", runPath(slug, runId), undefined, options);
    },
    events(slug, runId, options) {
      return transport.stream(`${runPath(slug, runId)}/events`, options);
    },
    cancel(slug, runId, options) {
      return transport.request("POST", `${runPath(slug, runId)}/cancel`, undefined, options);
    },
  };
}
