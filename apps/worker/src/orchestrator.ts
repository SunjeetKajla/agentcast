import { access } from "node:fs/promises";
import { join } from "node:path";
import {
  GATE_DECISIONS,
  STAGES,
  jobPaths,
  type GateDecision,
  type GateName,
  type Job,
  type JobConfig,
  type JobStatus,
  type StageName,
  type StageState,
} from "@agentcast/shared";
import { writeArtifact } from "@agentcast/shared/node";
import type { Logger } from "pino";
import { z } from "zod";
import { EventBus } from "./bus.ts";
import { createContext, decisionPath } from "./context.ts";
import { WorkerError } from "./errors.ts";
import { rm } from "node:fs/promises";
import { PipelineRepair } from "./recovery.ts";
import type { GateAction, GateFn, StageRegistry } from "./stages/index.ts";
import type { JobStore } from "./store.ts";

type RunnableStage = Exclude<StageName, GateName>;

/** A job this process is driving. `job` is the source of truth; state.json follows it. */
type Live = {
  job: Job;
  bus: EventBus;
  abort: AbortController;
  saving: Promise<void>;
  signals: Map<string, { promise: Promise<void>; resolve: () => void; reject: (reason: unknown) => void }>;
};

const TERMINAL: JobStatus[] = ["done", "failed", "cancelled"];
const isGate = (name: StageName): name is GateName => STAGES.find((s) => s.name === name)?.gate === true;
const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * Runs each job's stage graph (STAGES): starts every pending stage whose `after` stages are done or
 * skipped, waits at gates, and keeps state.json and the event stream up to date. Never blocks a request:
 * stages run in the background and the API only reads state.
 *
 * Not yet: resource pools, retries with backoff, per-stage cache keys (TEAM_TASKS.md, Kaustav task 2).
 */
export class Orchestrator {
  private readonly lives = new Map<string, Promise<Live | undefined>>();
  /** Jobs with a gate action in progress: one at a time, and the gate can't be decided meanwhile. */
  private readonly acting = new Set<string>();

  constructor(
    private readonly store: JobStore,
    private readonly stages: StageRegistry,
    private readonly gates: { [G in GateName]?: GateFn<G> },
    private readonly log: Logger,
    private readonly actions: {
      [G in GateName]?: Record<string, GateAction>;
    } = {},
  ) {}

  /**
   * POST /jobs/:id/gates/:gate/actions/:action: work a waiting gate does without releasing it (edit a
   * step, add a flow). The payload is checked now; the work runs in the background and reports
   * "action" events (started, then done or failed). Artifacts it rewrites announce themselves.
   */
  async act(id: string, gate: GateName, name: string, body: unknown): Promise<{ accepted: true }> {
    const live = await this.require(id);
    const action = this.actions[gate]?.[name];
    if (!action) throw new WorkerError(404, `no action ${name} at ${gate}`);
    const state = live.job.stages[gate];
    if (state.status !== "waiting") throw new WorkerError(409, `${gate} isn't waiting (it's ${state.status})`);
    if (this.acting.has(id)) throw new WorkerError(409, "another change is still being tried; wait for it to finish");
    const parsed = action.schema.safeParse(body ?? {});
    if (!parsed.success) throw new WorkerError(400, z.prettifyError(parsed.error));
    this.acting.add(id);
    const ctx = this.context(live, gate, state.attempts + 1);
    live.bus.emit({ type: "action", gate, name, status: "started" });
    void action
      .run(ctx, parsed.data)
      .then((result) =>
        live.bus.emit({
          type: "action",
          gate,
          name,
          status: "done",
          message: action.done(result),
        }),
      )
      .catch((err) => {
        if (!live.abort.signal.aborted) this.log.warn({ err, jobId: id, gate, action: name }, "gate action failed");
        live.bus.emit({
          type: "action",
          gate,
          name,
          status: "failed",
          message: errorMessage(err).slice(0, 500),
        });
      })
      .finally(() => this.acting.delete(id));
    return { accepted: true };
  }

  async create(config: JobConfig): Promise<Job> {
    const created = await this.store.create(config);
    const live = (await this.find(created.id))!;
    live.bus.emit({ type: "job", status: "queued" });
    this.advance(live);
    return structuredClone(live.job);
  }

  async get(id: string): Promise<Job | undefined> {
    const live = await this.find(id);
    return live && structuredClone(live.job);
  }

  /** Every job, newest first. */
  async list(): Promise<Job[]> {
    const jobs = await Promise.all(
      (await this.store.ids()).map(async (id) => {
        const live = this.lives.has(id) ? await this.find(id) : undefined;
        if (live) return structuredClone(live.job);
        return this.store.load(id).catch((err) => {
          this.log.warn({ err, jobId: id }, "unreadable job");
          return undefined;
        });
      }),
    );
    return jobs.filter((j) => j !== undefined).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async events(id: string): Promise<EventBus | undefined> {
    return (await this.find(id))?.bus;
  }

  /** POST /jobs/:id/gates/:gate */
  async decide(id: string, gate: GateName, body: unknown): Promise<Job> {
    const live = await this.require(id);
    const state = live.job.stages[gate];
    if (state.status !== "waiting")
      throw new WorkerError(409, `${gate} isn't waiting for a decision (it's ${state.status})`);
    if (this.acting.has(id))
      throw new WorkerError(409, "a change to the flows is still being tried; approve once it finishes");
    const parsed = GATE_DECISIONS[gate].safeParse(body);
    if (!parsed.success) throw new WorkerError(400, z.prettifyError(parsed.error));
    await this.release(live, gate, parsed.data as GateDecision<typeof gate>, {
      manual: true,
    });
    return structuredClone(live.job);
  }

  async cancel(id: string): Promise<Job> {
    const live = await this.require(id);
    if (live.job.status === "cancelled") {
      await Promise.all([live.saving, live.bus.flush()]);
      return structuredClone(live.job);
    }
    if (TERMINAL.includes(live.job.status)) throw new WorkerError(409, `job is already ${live.job.status}`);
    live.abort.abort();
    const activeAgents = new Map<string, Extract<ReturnType<EventBus["since"]>[number], { type: "agent" }>>();
    for (const event of live.bus.since(0)) if (event.type === "agent") activeAgents.set(event.agentId, event);
    for (const event of activeAgents.values()) if (event.status === "started" || event.status === "step") live.bus.emit({ type: "agent", stage: event.stage, agentId: event.agentId, title: event.title, status: "cancelled" });
    for (const { name } of STAGES) {
      const status = live.job.stages[name].status;
      if (status === "running" || status === "waiting" || status === "pending") {
        this.setStage(live, name, {
          status: "cancelled",
          finishedAt: new Date().toISOString(),
        });
      }
    }
    this.setJobStatus(live, "cancelled");
    await Promise.all([live.saving, live.bus.flush()]);
    return structuredClone(live.job);
  }

  /** A human completion signal, never credentials. An attempt number prevents stale-tab submissions. */
  async signal(id: string, stage: string, name: string, attempt: number): Promise<{ accepted: true }> {
    const live = await this.require(id);
    if (stage !== "auth" || name !== "signed-in") throw new WorkerError(400, "unsupported stage signal");
    const state = live.job.stages.auth;
    const waiter = live.signals.get(`auth/${attempt}/signed-in`);
    if (live.abort.signal.aborted || TERMINAL.includes(live.job.status) ||
        live.job.config.auth.mode === "public" || state.status !== "running" ||
        state.attempts !== attempt || !waiter)
      throw new WorkerError(409, "This sign-in attempt is no longer waiting. Refresh the job page.");
    waiter.resolve();
    return { accepted: true };
  }

  /** On start: carry on with every unfinished job. Stages that were running start again. */
  async resumeAll(): Promise<string[]> {
    const resumed: string[] = [];
    const unreadable: string[] = [];
    for (const id of await this.store.ids()) {
      let live: Live | undefined;
      try {
        live = await this.find(id);
      } catch (err) {
        // Usually a job folder from an older format; one summary line below instead of a stack per job.
        this.log.debug({ jobId: id, reason: (err as Error).message }, "can't resume an unreadable job");
        unreadable.push(id);
        continue;
      }
      if (!live || TERMINAL.includes(live.job.status)) continue;
      for (const { name } of STAGES) {
        if (live.job.stages[name].status === "running") {
          this.setStage(live, name, {
            status: "pending",
            message: "Restarted after a worker restart",
          });
        }
      }
      live.bus.emit({
        type: "log",
        level: "info",
        message: "Resumed after a worker restart",
      });
      this.advance(live);
      resumed.push(id);
    }
    return resumed;
  }

  /**
   * Stops every running stage without recording it as cancelled, so the next start resumes it.
   * Further results from this process are dropped.
   */
  async shutdown(): Promise<void> {
    for (const pending of this.lives.values()) (await pending)?.abort.abort();
    await this.flush();
  }

  /** Waits for every pending state and event write (tests, shutdown). */
  async flush(): Promise<void> {
    for (const pending of this.lives.values()) {
      const live = await pending;
      if (live) await Promise.all([live.saving, live.bus.flush()]);
    }
  }

  private async require(id: string): Promise<Live> {
    const live = await this.find(id);
    if (!live) throw new WorkerError(404, `no job ${id}`);
    return live;
  }

  private find(id: string): Promise<Live | undefined> {
    let pending = this.lives.get(id);
    if (!pending) {
      pending = this.load(id);
      this.lives.set(id, pending);
      pending.then(
        (live) => live || this.lives.delete(id),
        () => this.lives.delete(id),
      );
    }
    return pending;
  }

  private async load(id: string): Promise<Live | undefined> {
    const job = await this.store.load(id);
    if (!job) return undefined;
    const bus = await EventBus.open(id, join(this.store.dir(id), jobPaths.events), (err) =>
      this.log.error({ err, jobId: id }, "couldn't append to events.ndjson"),
    );
    const signals: Live["signals"] = new Map();
    const abort = new AbortController();
    abort.signal.addEventListener("abort", () => {
      for (const waiter of signals.values()) waiter.reject(abort.signal.reason);
      signals.clear();
    }, { once: true });
    return {
      job,
      bus,
      abort,
      saving: Promise.resolve(),
      signals,
    };
  }

  /** Start whatever is ready, then work out the job's status. Synchronous: stages run in the background. */
  private advance(live: Live): void {
    const { stages } = live.job;
    if (TERMINAL.includes(live.job.status)) return;
    const finished = (name: StageName) => stages[name].status === "done" || stages[name].status === "skipped";
    if (!STAGES.some((s) => stages[s.name].status === "failed")) {
      for (const info of STAGES) {
        if (stages[info.name].status !== "pending" || !info.after.every(finished)) continue;
        if (isGate(info.name)) this.openGate(live, info.name);
        else void this.runStage(live, info.name as RunnableStage);
      }
    }
    const statuses = STAGES.map((s) => stages[s.name].status);
    let status: JobStatus = "running";
    if (statuses.includes("running")) status = "running";
    else if (statuses.includes("failed")) status = "failed";
    else if (statuses.includes("waiting")) status = "waiting";
    else if (statuses.every((s) => s === "done" || s === "skipped")) status = "done";
    this.setJobStatus(live, status);
  }

  private async runStage(live: Live, name: RunnableStage): Promise<void> {
    const attempt = live.job.stages[name].attempts + 1;
    this.setStage(live, name, {
      status: "running",
      attempts: attempt,
      startedAt: new Date().toISOString(),
      finishedAt: undefined,
      message: undefined,
      error: undefined,
    });
    try {
      const result = await this.stages[name](this.context(live, name, attempt));
      if (live.abort.signal.aborted) return;
      this.setStage(live, name, {
        status: result?.skipped ? "skipped" : "done",
        finishedAt: new Date().toISOString(),
        message: result?.message,
      });
    } catch (err) {
      if (live.abort.signal.aborted) return;
      if (err instanceof PipelineRepair) {
        // Dependency closure: upstream approvals remain valid; changed scripts and preview reopen.
        const affected = new Set<StageName>([err.target]);
        for (const stage of STAGES) if (stage.after.some((dep) => affected.has(dep))) affected.add(stage.name);
        if (affected.has("script")) {
          await rm(join(this.store.dir(live.job.id), jobPaths.qualityRevision), { force: true });
          // A previous director session contains obsolete source spans and approved copy.
          await rm(join(this.store.dir(live.job.id), "render/DIRECTOR.md"), { force: true });
        }
        for (const stage of affected) {
          if (isGate(stage)) await rm(join(this.store.dir(live.job.id), decisionPath(stage)), { force: true });
          this.setStage(live, stage, { status: "pending", progress: undefined, finishedAt: undefined, error: undefined, message: err.message });
        }
        await live.saving;
        live.bus.emit({ type: "log", stage: name, level: "info", message: err.message });
        this.advance(live);
        return;
      }
      this.log.error({ err, jobId: live.job.id, stage: name }, "stage failed");
      this.setStage(live, name, {
        status: "failed",
        finishedAt: new Date().toISOString(),
        error: { message: errorMessage(err) },
      });
    } finally {
      const prefix = `${name}/${attempt}/`;
      for (const [key, waiter] of live.signals) if (key.startsWith(prefix)) {
        live.signals.delete(key);
        waiter.reject(new Error("The stage attempt has finished."));
      }
    }
    this.advance(live);
  }

  private openGate(live: Live, gate: GateName): void {
    const pass = () =>
      void this.release(live, gate, { action: "approve" }, { manual: false }).catch(() => {});
    const wait = () =>
      this.setStage(live, gate, {
        status: "waiting",
        // When the wait began, so the job page can time it and place it on the run's timeline.
        startedAt: new Date().toISOString(),
        finishedAt: undefined,
        message: "Waiting for your review",
      });
    if (live.job.config.autopilot) pass();
    // Only a film plan is worth stopping for; a scouted or signed-in job may have none.
    else if (gate === "gate-plan")
      void access(join(this.store.dir(live.job.id), jobPaths.filmPlan)).then(wait, pass);
    else wait();
  }

  /** Save the decision, apply it, and let the pipeline continue (or, for a preview revise, go back). */
  private async release<G extends GateName>(
    live: Live,
    gate: G,
    decision: GateDecision<G>,
    { manual }: { manual: boolean },
  ): Promise<void> {
    const attempt = live.job.stages[gate].attempts + 1;
    const prev = live.job.stages[gate];
    this.setStage(live, gate, {
      status: "running",
      attempts: attempt,
      // A gate opened for review started when it began waiting; on autopilot it starts now.
      startedAt: prev.status === "waiting" && prev.startedAt ? prev.startedAt : new Date().toISOString(),
      message: "Applying the review",
    });
    const ctx = this.context(live, gate, attempt);
    try {
      await writeArtifact(ctx.path(decisionPath(gate)), GATE_DECISIONS[gate], decision);
      if (live.abort.signal.aborted) return;
      await this.gates[gate]?.(ctx, decision);
    } catch (err) {
      if (live.abort.signal.aborted) return;
      if (manual) {
        // A decision that doesn't fit the job (e.g. an unknown flow id): keep waiting, tell the caller.
        this.setStage(live, gate, {
          status: "waiting",
          message: `Couldn't apply that: ${errorMessage(err)}`,
        });
        throw new WorkerError(400, errorMessage(err));
      }
      this.setStage(live, gate, {
        status: "failed",
        error: { message: errorMessage(err) },
      });
      this.advance(live);
      throw err;
    }
    if (live.abort.signal.aborted) return;
    if (gate === "gate-preview" && decision.action === "revise") {
      this.setStage(live, "direct", {
        status: "pending",
        message: `Revising: ${decision.revise}`,
      });
      this.setStage(live, "preview", { status: "pending", message: undefined });
      this.setStage(live, gate, { status: "pending", message: undefined });
    } else {
      const message = manual ? "Approved" : "Approved on autopilot";
      this.setStage(live, gate, {
        status: "done",
        finishedAt: new Date().toISOString(),
        message,
      });
    }
    this.advance(live);
  }

  private context(live: Live, stage: StageName, attempt: number) {
    return createContext({
      jobId: live.job.id,
      stage,
      attempt,
      config: live.job.config,
      dir: this.store.dir(live.job.id),
      signal: live.abort.signal,
      bus: live.bus,
      when: (name) => {
        if (live.abort.signal.aborted) return Promise.reject(live.abort.signal.reason);
        const state = live.job.stages[stage];
        if (state.status !== "running" || state.attempts !== attempt)
          return Promise.reject(new Error("The stage attempt is not running."));
        const key = `${stage}/${attempt}/${name}`;
        let waiter = live.signals.get(key);
        if (!waiter) {
          let resolve!: () => void;
          let reject!: (reason: unknown) => void;
          const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
          // Closing the Chrome window can finish the stage without consuming this signal.
          void promise.catch(() => {});
          waiter = { promise, resolve, reject };
          live.signals.set(key, waiter);
        }
        return waiter.promise;
      },
    });
  }

  private setStage(live: Live, name: StageName, patch: Partial<StageState>): void {
    const next = { ...live.job.stages[name], ...patch };
    live.job.stages[name] = next;
    this.touch(live);
    live.bus.emit({
      type: "stage",
      stage: name,
      status: next.status,
      attempt: next.attempts > 0 ? next.attempts : undefined,
      message: next.message,
      error: next.error,
    });
  }

  private setJobStatus(live: Live, status: JobStatus): void {
    if (live.job.status === status) return;
    live.job.status = status;
    this.touch(live);
    live.bus.emit({ type: "job", status });
  }

  /** Mark updated and queue a state.json write (writes are serialized per job). */
  private touch(live: Live): void {
    live.job.updatedAt = new Date().toISOString();
    const snapshot = structuredClone(live.job);
    live.saving = live.saving
      .then(() => this.store.save(snapshot))
      .catch((err) => this.log.error({ err, jobId: live.job.id }, "couldn't save state.json"));
  }
}
