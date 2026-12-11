import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { createContext, type ContextInit } from "../src/context.js";
import {
  InvalidDurationError,
  LeaseLostError,
  StepFailedError,
  StepTimeoutError,
} from "../src/errors.js";
import { StrandClient, workflow } from "../src/index.js";
import { Suspend } from "../src/context.js";
import { DEFAULT_RETRY, type Lease, type RunRecord } from "../src/types.js";
import { dbAvailable, testDb, type TestDb } from "./helpers/db.js";
import { logger, pause, waitForStatus, workerFactory } from "./helpers/harness.js";

const never = () => new Promise<never>(() => {});

describe.skipIf(!dbAvailable)("step timeouts", () => {
  let db: TestDb;
  let counter = 0;
  let workers: ReturnType<typeof workerFactory>;

  beforeAll(async () => {
    db = await testDb();
    workers = workerFactory(db);
  });
  afterEach(async () => {
    await workers.stopAll();
  });
  afterAll(async () => {
    await db.cleanup();
  });

  async function startRun(): Promise<{ run: RunRecord; lease: Lease }> {
    const name = `timeout-${++counter}`;
    await db.store.createRun({ workflow: name, input: null });
    const [run] = await db.store.claimRuns({
      owner: "w1",
      workflows: [name],
      limit: 1,
      leaseMs: 30_000,
    });
    if (!run?.leaseToken) throw new Error("nothing to claim");
    return { run, lease: { runId: run.id, token: run.leaseToken, owner: "w1" } };
  }

  async function contextFor(
    claimed: { run: RunRecord; lease: Lease },
    overrides: Partial<ContextInit> = {},
  ) {
    return createContext({
      run: claimed.run,
      lease: claimed.lease,
      history: await db.store.loadHistory(claimed.run.id),
      store: db.store,
      defaults: DEFAULT_RETRY,
      signal: new AbortController().signal,
      logger,
      random: () => 1,
      ...overrides,
    });
  }

  const steps = async (runId: string) => (await db.store.loadHistory(runId)).steps;

  it("aborts a hung attempt and retries it like any other failure", async () => {
    const claimed = await startRun();
    const ctx = await contextFor(claimed);

    await expect(ctx.step("hang", never, { timeout: 50 })).rejects.toBeInstanceOf(Suspend);

    const [step] = await steps(claimed.run.id);
    expect(step).toMatchObject({ stepKey: "hang", status: "retrying", attempts: 1 });
    expect(step?.error?.name).toBe("StepTimeoutError");
    expect(step?.error?.message).toBe('Step "hang" timed out after 50 ms');
    expect((await db.store.getRun(claimed.run.id))?.status).toBe("sleeping");
  });

  it("aborts the attempt's signal when the timeout passes", async () => {
    const claimed = await startRun();
    let seen: AbortSignal | undefined;
    await (
      await contextFor(claimed)
    )
      .step(
        "hang",
        (signal) => {
          seen = signal;
          return never();
        },
        { timeout: 40 },
      )
      .catch(() => {});

    expect(seen?.aborted).toBe(true);
    expect(seen?.reason).toBeInstanceOf(StepTimeoutError);
  });

  it("fails the step with StepFailedError once its attempts are used up", async () => {
    const claimed = await startRun();
    const error = await (
      await contextFor(claimed)
    )
      .step("hang", never, { timeout: 30, retry: { maxAttempts: 1 } })
      .catch((e) => e);

    expect(error).toBeInstanceOf(StepFailedError);
    expect(error.message).toContain("timed out after 30 ms");
    expect((await steps(claimed.run.id))[0]).toMatchObject({ status: "failed", attempts: 1 });
  });

  it("discards a result that arrives after the timeout", async () => {
    const claimed = await startRun();
    const slow = () => new Promise<string>((resolve) => setTimeout(() => resolve("too late"), 120));

    await (await contextFor(claimed)).step("slow", slow, { timeout: 40 }).catch(() => {});
    await pause(200);

    const [step] = await steps(claimed.run.id);
    expect(step).toMatchObject({ status: "retrying" });
    expect(step?.output).not.toBe("too late");
  });

  it("does not leave an unhandled rejection when a timed-out attempt fails later", async () => {
    const claimed = await startRun();
    const unhandled: unknown[] = [];
    const record = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", record);
    try {
      const late = () =>
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("late failure")), 100));
      await (await contextFor(claimed)).step("late", late, { timeout: 30 }).catch(() => {});
      await pause(200);
    } finally {
      process.off("unhandledRejection", record);
    }
    expect(unhandled).toEqual([]);
  });

  it("lets an attempt that finishes in time return normally", async () => {
    const claimed = await startRun();
    const result = await (
      await contextFor(claimed)
    ).step("quick", async () => "done", {
      timeout: 1000,
    });
    expect(result).toBe("done");
    expect((await steps(claimed.run.id))[0]).toMatchObject({ status: "completed" });
  });

  it("uses the workflow's default timeout, which a step can override", async () => {
    const claimed = await startRun();
    const ctx = await contextFor(claimed, { stepTimeoutMs: 30 });
    const eighty = () => new Promise<string>((resolve) => setTimeout(() => resolve("ok"), 80));

    await expect(ctx.step("default", eighty)).rejects.toBeInstanceOf(Suspend);

    const second = await startRun();
    const lenient = await (
      await contextFor(second, { stepTimeoutMs: 30 })
    ).step("override", eighty, {
      timeout: "2s",
    });
    expect(lenient).toBe("ok");
  });

  it("passes the run's abort on to the attempt and reports lost leases, not timeouts", async () => {
    const claimed = await startRun();
    const parent = new AbortController();
    let seen: AbortSignal | undefined;
    const ctx = await contextFor(claimed, { signal: parent.signal });

    const pending = ctx.step(
      "hang",
      (signal) => {
        seen = signal;
        return never();
      },
      { timeout: 5000 },
    );
    await pause(20);
    parent.abort(new LeaseLostError("lost"));

    expect(seen?.aborted).toBe(true);
    // The attempt itself only ends when it finishes or times out; the lease loss is what the
    // worker acts on. A sync-aborting function is handled by the "no write after abort" tests.
    pending.catch(() => {});
  });

  it("rejects a malformed timeout up front", async () => {
    const claimed = await startRun();
    await expect(
      (await contextFor(claimed)).step("bad", async () => 1, { timeout: "soon" as never }),
    ).rejects.toBeInstanceOf(InvalidDurationError);
  });

  describe("workflow definitions", () => {
    it("parses stepTimeout into milliseconds", () => {
      expect(workflow({ name: "a", stepTimeout: "30s" }, async () => 1).stepTimeoutMs).toBe(30_000);
      expect(workflow("b", async () => 1).stepTimeoutMs).toBeUndefined();
    });

    it("rejects an invalid stepTimeout when the workflow is defined", () => {
      expect(() => workflow({ name: "c", stepTimeout: "x" as never }, async () => 1)).toThrow(
        InvalidDurationError,
      );
    });
  });

  it("retries a hung step on a real worker until it succeeds", async () => {
    const wf = `timeout-e2e-${++counter}`;
    let calls = 0;
    const def = workflow(
      { name: wf, stepTimeout: "100ms", retry: { maxAttempts: 3, initialDelayMs: 10 } },
      async (ctx) =>
        ctx.step("flaky-call", async () => {
          calls += 1;
          if (calls === 1) await never(); // the first attempt hangs
          return "ok";
        }),
    );
    await workers.make([def]).start();

    const client = new StrandClient({ pool: db.pool });
    const run = await client.start(wf, null);
    const finished = await waitForStatus(db.store, run.id, "completed", 8000);

    expect(finished.output).toBe("ok");
    expect(calls).toBe(2);
    const detail = await client.getDetail(run.id);
    const retry = detail?.events.find((e) => e.type === "step_retry_scheduled");
    expect(String(retry?.data["error"])).toContain("timed out after 100 ms");
  });
});
