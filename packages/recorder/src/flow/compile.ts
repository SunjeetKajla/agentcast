import { watchOutputs, type OutputOptions } from "./output.ts";
import { setTimeout as delay } from "node:timers/promises";
import { access, link, mkdir, mkdtemp, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  Flow,
  Timeline,
  type Layout,
  type ReplayEntry,
  type TimelineEvent,
} from "@agentcast/shared";
import { writeArtifact } from "@agentcast/shared/node";
import {
  recordLive,
  LiveStallError,
  type LiveOptions,
  type LiveRecording,
} from "../live.ts";
import { watchable } from "../timing.ts";
import type { CaptureDiagnostic, NavigationInterval } from "../diagnostics.ts";
import { recordStateSequence } from "../states.ts";
import { recordStudio } from "../studio.ts";
import { createActuator, type CursorSample } from "./act.ts";
import { abortable } from "./control.ts";
import { redactor, type RepairContext } from "./heal.ts";
import {
  installRecordingHygiene,
  maskedScreenshot,
  type HygieneOptions,
} from "./hygiene.ts";
import {
  resolveTarget,
  LocatorResolutionError,
  type LocateOptions,
  type ResolvedTarget,
} from "./locate.ts";
import {
  OutcomeError,
  snapshotOutcome,
  verifyOutcome,
  type OutcomeState,
} from "./outcome.ts";
import { pageLayout } from "./layout.ts";
import { cachedLocator, replayKey, saveReplayEntries } from "./replay.ts";
import { trackSettle, waitForSettle } from "./settle.ts";
import { selectMatch } from "./select.ts";

export interface FlowOptions extends LiveOptions {
  captureMode?: "live" | "studio" | "states";
  /** Defaults to timeline.json/replay-plan.json beside outputPath. */
  timelinePath?: string;
  replayPlanPath?: string;
  recordingId?: string;
  locate?: Omit<
    LocateOptions,
    | "signal"
    | "persist"
    | "repair"
    | "flowId"
    | "formFactor"
    | "replayPlanPath"
    | "secretValues"
  >;
  hygiene?: Omit<HygieneOptions, "signal">;
  settleTimeoutMs?: number;
  outcomeTimeoutMs?: number;
  random?: () => number;
  /** Sanitized progress, suitable for the worker's existing log/event hooks. */
  onTake?: (take: FlowTake) => void;
  /** Keep audio the product makes during the flow (PRD §9.7.8): `<dir>/<flowId>-NN.<ext>` and `<dir>/<flowId>.json`. */
  outputs?: OutputOptions;
  /**
   * On the last take, keep footage that missed the stall limits but is still watchable (WATCHABLE)
   * instead of failing the flow. The take is reported "ok" with a reason saying how uneven it is.
   */
  acceptUneven?: boolean;
}
export interface FlowTake {
  attempt: number;
  status: "failed" | "ok";
  stepId?: string;
  reason?: string;
  kind?: "success" | "locator" | "action" | "outcome" | "capture-stall";
  retryable?: boolean;
  diagnostics?: CaptureDiagnostic[];
  navigation?: NavigationInterval[];
}
export interface FlowRecording extends LiveRecording {
  timeline: Timeline;
  cursorSamples: CursorSample[];
  flowTakes: FlowTake[];
}
export class FlowRecordingError extends Error {
  readonly code = "flow.failed";
  constructor(public readonly takes: FlowTake[]) {
    super(
      `Flow failed after ${takes.length} take(s): ${takes.at(-1)?.reason ?? "unknown failure"}`,
    );
    this.name = "FlowRecordingError";
  }
}
class StepFailure extends Error {
  constructor(
    public readonly stepId: string,
    public readonly repair: RepairContext,
    public readonly kind: "locator" | "action" | "outcome" = "locator",
    public readonly navigation: NavigationInterval[] = [],
  ) {
    super(repair.reason);
  }
}

/** A wait only pauses; agents sometimes attach a vague target to it (`{ role: "button" }`), which can't be resolved and isn't used. */
const targeted = (step: Flow["steps"][number]) => !!step.target && step.action !== "wait";

async function unused(path: string) {
  await access(path).then(
    () => {
      throw new Error("Recording output already exists");
    },
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    },
  );
}

/** Compile one flow into a verified take. All retry causes share a single hard limit of three. */
export async function recordFlow(
  input: Flow,
  options: FlowOptions,
): Promise<FlowRecording> {
  const flow = Flow.parse(input),
    maxTakes = options.maxTakes ?? 3;
  if (!Number.isInteger(maxTakes) || maxTakes < 1 || maxTakes > 3)
    throw new Error("Flow recording needs 1–3 takes");
  if (!flow.steps.some((step) => !["wait", "navigate"].includes(step.action)))
    throw new Error(
      "A flow needs an interaction, not only navigation or waits",
    );
  if (new Set(flow.steps.map((step) => step.id)).size !== flow.steps.length)
    throw new Error("Flow step IDs must be unique");
  if (!["http:", "https:"].includes(new URL(flow.startUrl).protocol))
    throw new Error("Flow start URL must be HTTP(S)");
  for (const budget of [
    options.settleTimeoutMs ?? 4000,
    options.outcomeTimeoutMs ?? 5000,
  ])
    if (!Number.isFinite(budget) || budget <= 0)
      throw new Error("Invalid flow verification budget");
  options.signal?.throwIfAborted();
  const outputPath = resolve(options.outputPath),
    timelinePath = resolve(
      options.timelinePath ?? join(dirname(outputPath), "timeline.json"),
    );
  const replayPlanPath = resolve(
    options.replayPlanPath ?? join(dirname(outputPath), "replay-plan.json"),
  );
  const recordingId = options.recordingId ?? basename(outputPath, ".mp4");
  if (
    new Set([outputPath, timelinePath, replayPlanPath]).size !== 3 ||
    !outputPath.toLowerCase().endsWith(".mp4")
  )
    throw new Error("Flow artifacts need distinct paths and an MP4 output");
  await Promise.all([unused(outputPath), unused(timelinePath)]);
  const secrets = [
    ...(options.hygiene?.secretValues ?? []),
    ...flow.steps
      .filter((step) => step.secret && step.value)
      .map((step) => step.value!),
  ];
  const redact = redactor(secrets),
    formFactor = options.browser?.formFactor ?? "desktop";
  // IDs label schema relationships; reject private IDs rather than corrupting references by redaction.
  for (const id of [flow.id, ...flow.steps.map((step) => step.id), recordingId])
    if (redact(id) !== id)
      throw new Error("Recording identifiers must not contain secrets");
  const takes: FlowTake[] = [];
  let repairStep: string | undefined, repair: RepairContext | undefined;
  await mkdir(dirname(outputPath), { recursive: true });
  await mkdir(dirname(timelinePath), { recursive: true });
  const directory = await mkdtemp(
    join(dirname(outputPath), ".agentcast-flow-"),
  );
  try {
    for (let attempt = 1; attempt <= maxTakes; attempt++) {
      options.signal?.throwIfAborted();
      const stagedVideo = join(directory, `take-${attempt}.mp4`);
      const entries: Record<string, ReplayEntry> = Object.create(null);
      const events: TimelineEvent[] = [],
        dead: [number, number][] = [];
      let cursorSamples: CursorSample[] = [],
        viewport = { w: 1, h: 1, dpr: 1 };
      let preparedTarget: ResolvedTarget | undefined;
      try {
        const recording = await (options.captureMode === "states" ? recordStateSequence : options.captureMode === "studio" ? recordStudio : recordLive)(
          {
            ...options,
            outputPath: stagedVideo,
            maxTakes: 1,
            ...(options.acceptUneven && attempt === maxTakes
              ? { acceptStall: watchable }
              : {}),
            prepare: async (session, _innerAttempt, signal) => {
              const hygiene = await installRecordingHygiene(session.page, {
                // A flow that works the consent banner itself needs to see it.
                hideConsent: !flow.steps.some((step) => /cookie|consent|accept/i.test(`${step.target?.text ?? ""} ${step.target?.label ?? ""} ${step.target?.near ?? ""}`)),
                ...options.hygiene,
                secretValues: secrets,
                signal,
              });
              if (options.prepare)
                await options.prepare(session, attempt, signal);
              else
                await session.page.goto(flow.startUrl, {
                  waitUntil: "domcontentloaded",
                  timeout: 45000,
                });
              await abortable(hygiene.ready(), signal);
              await waitForSettle(session.page, {
                signal,
                timeoutMs: options.settleTimeoutMs,
              });
              // Hydration/initial locator healing belongs before the source-video clock.
              // Keep learning staged; the same semantic locator is revalidated during capture.
              const first = flow.steps[0]!;
              if (targeted(first)) {
                try {
                  preparedTarget = await resolveTarget(session.page, first, {
                    ...options.locate,
                    settle: false,
                    signal,
                    flowId: flow.id,
                    formFactor,
                    replayPlanPath,
                    persist: false,
                    secretValues: secrets,
                    repair: first.id === repairStep ? repair : undefined,
                  });
                } catch (error) {
                  signal.throwIfAborted();
                  if (!(error instanceof LocatorResolutionError)) throw error;
                  const state = await snapshotOutcome(
                    session.page,
                    secrets,
                  ).catch(() => undefined);
                  throw new StepFailure(first.id, {
                    reason: redact(error.message),
                    before: state?.aria ?? "",
                    after: state?.aria ?? "",
                  });
                }
              }
              const size = session.page.viewportSize()!;
              viewport = {
                w: size.width,
                h: size.height,
                dpr: await session.page.evaluate(() => devicePixelRatio),
              };
              await session.page.mouse.move(size.width / 2, size.height / 2);
            },
          },
          async (controls) => {
            const { page, signal, now } = controls;
            const outputs = options.outputs ? await watchOutputs(page, { ...options.outputs, flowId: flow.id, now }) : undefined;
            // The page as an action finds it: what the action does next may cover this up.
            let found: Layout | undefined;
            const actuator = createActuator(page, {
              onReady: async () => {
                const at = now() / 1000;
                const layout = await abortable(pageLayout(page), signal);
                if (layout) found = { ...layout, at };
              },
              signal,
              now,
              motion: controls.motion,
              ...(controls.sleep ? { sleep: controls.sleep } : {}),
              random: options.random,
            });
            cursorSamples = actuator.samples;
            try {
              for (const step of flow.steps) {
                signal.throwIfAborted();
                controls.markStep?.(step.id);
                let phase: "locator" | "action" | "outcome" = "locator";
                let before: OutcomeState | undefined,
                  beforeImage: Buffer | undefined,
                  target: ResolvedTarget | undefined;
                const tracker = trackSettle(page, {
                  signal,
                  now,
                  timeoutMs: options.settleTimeoutMs,
                });
                try {
                  const lookupStart = now();
                  if (step === flow.steps[0] && preparedTarget) {
                    const verified = await abortable(
                      selectMatch(
                        page,
                        preparedTarget.locator,
                        step,
                        options.locate?.maxCandidates ?? 100,
                      ),
                      signal,
                    );
                    if (verified.match)
                      target = { ...preparedTarget, ...verified.match };
                  }
                  if (targeted(step) && !target)
                    target = await resolveTarget(page, step, {
                      ...options.locate,
                      signal,
                      flowId: flow.id,
                      formFactor,
                      replayPlanPath,
                      persist: false,
                      secretValues: secrets,
                      repair: step.id === repairStep ? repair : undefined,
                    });
                  if (now() - lookupStart > 600)
                    dead.push([(lookupStart + 600) / 1000, now() / 1000]);
                  if (step.secret && target)
                    await target.locator.evaluate(
                      (element) =>
                        element.setAttribute("data-agentcast-redact", ""),
                      undefined,
                      { timeout: 1000 },
                    );
                  before = await abortable(
                    snapshotOutcome(page, secrets),
                    signal,
                  );
                  if (options.locate?.heal)
                    beforeImage = await maskedScreenshot(page, secrets, signal);
                  const url = redact(page.url());
                  found = undefined;
                  phase = "action";
                  outputs?.beginAction(step.id);
                  const action = await actuator.run(step, target);
                  phase = "outcome";
                  const waitStart = now();
                  const immediate = await abortable(
                    snapshotOutcome(page, secrets),
                    signal,
                  );
                  let firstChangeMs =
                    immediate.signature !== before.signature ||
                    immediate.url !== before.url
                      ? waitStart
                      : undefined;
                  const settled = await tracker.wait();
                  firstChangeMs ??= settled.firstChangeMs;
                  for (const window of settled.motion)
                    controls.markMotion(window.startMs, window.endMs);
                  const previous = await cachedLocator(
                    replayPlanPath,
                    formFactor,
                    replayKey(step.id, flow.id),
                  );
                  const outcome = await verifyOutcome(page, step, before, {
                    signal,
                    timeoutMs:
                      options.outcomeTimeoutMs ??
                      (step.expect?.length || previous?.learnedExpect?.length
                        ? 15_000
                        : 5000),
                    secretValues: secrets,
                    locator: target?.locator,
                    selectedValue: action.selectedValue,
                    learned: previous?.learnedExpect,
                    onObservation: (state) => {
                      if (
                        state.signature !== before!.signature ||
                        state.url !== before!.url
                      )
                        firstChangeMs ??= now();
                    },
                  });
                  // Conservatively cut only genuinely static waits, never observed animation/result changes.
                  if (
                    !settled.motion.length &&
                    (firstChangeMs === undefined ? now() : firstChangeMs - 200) >
                      waitStart + 600
                  )
                    dead.push([
                      (waitStart + 600) / 1000,
                      (firstChangeMs === undefined
                        ? now()
                        : firstChangeMs - 200) / 1000,
                    ]);
                  const label = redact(
                    step.narrationHint ??
                      step.target?.text ??
                      step.target?.label ??
                      step.expected ??
                      step.action,
                  );
                  events.push({
                    t: action.at,
                    flowId: flow.id,
                    stepId: step.id,
                    kind: step.action,
                    label,
                    url,
                    ...action,
                    ...(found ? { layout: found } : {}),
                    value:
                      step.value === undefined
                        ? undefined
                        : step.secret || redact(step.value) !== step.value
                          ? { redacted: true }
                          : step.value,
                  });
                  await controls.captureState?.();
                  const settledAt = now() / 1000;
                  const layout = await abortable(
                    pageLayout(page, action.bbox),
                    signal,
                  );
                  events.push({
                    t: settledAt,
                    flowId: flow.id,
                    stepId: step.id,
                    kind: "settled",
                    label,
                    url: outcome.after.url,
                    bbox: action.bbox,
                    ...(layout ? { layout } : {}),
                  });
                  const entry =
                    target?.entry ??
                    (!targeted(step)
                      ? {
                          strategy: "text" as const,
                          locator: "",
                          lastOk: new Date().toISOString(),
                        }
                      : undefined);
                  if (entry)
                    entries[replayKey(step.id, flow.id)] = {
                      ...entry,
                      learnedExpect: outcome.learned,
                    };
                } catch (error) {
                  signal.throwIfAborted();
                  // Corrupt artifacts/provider/configuration errors must not be misreported as UI failures.
                  if (!before && !(error instanceof LocatorResolutionError))
                    throw error;
                  const after =
                    error instanceof OutcomeError
                      ? error.after
                      : await snapshotOutcome(page, secrets).catch(() => before);
                  const reason = redact(
                    error instanceof Error ? error.message : "Action failed",
                  ).slice(0, 2000);
                  const afterImage = options.locate?.heal
                    ? await maskedScreenshot(page, secrets, signal).catch(
                        () => undefined,
                      )
                    : undefined;
                  throw new StepFailure(
                    step.id,
                    {
                      reason,
                      before: before?.aria ?? "",
                      after: after?.aria ?? "",
                      beforeImage,
                      afterImage,
                    },
                    error instanceof LocatorResolutionError
                      ? "locator"
                      : error instanceof OutcomeError ? "outcome" : phase,
                    tracker.navigation().map((interval) => ({ ...interval, stepId: step.id })),
                  );
                } finally {
                  outputs?.endAction();
                  tracker.dispose();
                }
              }
              // Keep the verified final result on film. The last condition can
              // otherwise resolve after the final encoded frame, leaving no payoff.
              await delay(1200, undefined, { signal });
            } finally {
              await outputs?.stop();
              const last = events.findLast((event) => event.kind === "settled");
              // A result can arrive during output drain. Commit that final state, not the loading state.
              if (outputs && last && now() / 1000 - last.t > 0.3 && !signal.aborted) {
                await controls.captureState?.();
                last.t = now() / 1000;
                last.url = redact(page.url());
                last.layout = await abortable(pageLayout(page, last.bbox), signal);
              }
            }
          },
        );
        options.signal?.throwIfAborted();
        const duration = recording.duration;
        const timeline = Timeline.parse({
          schemaVersion: 2,
          recordingId,
          formFactor,
          viewport,
          fps: 30,
          duration,
          flows: [{ flowId: flow.id, in: 0, out: duration }],
          events,
          dead: dead
            .map(([a, b]) => [Math.max(0, a), Math.min(duration, b)])
            .filter(([a, b]) => b! > a!),
        });
        const stagedTimeline = join(directory, "timeline.json");
        await writeArtifact(stagedTimeline, Timeline, timeline);
        let videoPublished = false,
          timelinePublished = false;
        try {
          // Exclusive links prevent overwriting a recording published by a concurrent caller.
          await link(stagedVideo, outputPath);
          videoPublished = true;
          await link(stagedTimeline, timelinePath);
          timelinePublished = true;
          await saveReplayEntries(
            replayPlanPath,
            formFactor,
            entries,
            options.signal,
          );
        } catch (error) {
          if (videoPublished) await rm(outputPath, { force: true });
          if (timelinePublished) await rm(timelinePath, { force: true });
          throw error;
        }
        const { stall } = recording;
        const take: FlowTake =
          stall.status === "failed"
            ? {
                attempt,
                status: "ok",
                reason: `kept although uneven: ${stall.effectiveFps.toFixed(1)} fps while moving, p95 frame gap ${Math.round(stall.p95GapMs)} ms, longest ${Math.round(stall.maxGapMs)} ms`,
              }
            : { attempt, status: "ok" };
        take.kind = "success";
        take.retryable = false;
        take.diagnostics = recording.takes.at(-1)?.diagnostics;
        take.navigation = recording.takes.at(-1)?.navigation;
        takes.push(take);
        options.onTake?.(take);
        return {
          ...recording,
          path: outputPath,
          timeline,
          cursorSamples,
          flowTakes: takes,
        };
      } catch (error) {
        options.signal?.throwIfAborted();
        if (
          !(error instanceof StepFailure) &&
          !(error instanceof LiveStallError)
        )
          throw error;
        const take: FlowTake = {
          attempt,
          status: "failed",
          stepId: error.stepId,
          kind: error.kind,
          retryable: error instanceof LiveStallError || !!options.locate?.heal,
          diagnostics: error instanceof LiveStallError ? error.diagnostics : undefined,
          navigation: error.navigation,
          reason: redact(error.message),
        };
        takes.push(take);
        options.onTake?.(take);
        if (error instanceof StepFailure) {
          // Deterministic resolution/action/outcome errors have already exhausted local polling
          // and recovery. Replaying unchanged mutating steps cannot repair them.
          if (!options.locate?.heal) break;
          repairStep = error.stepId;
          repair = error.repair;
        }
      }
    }
    throw new FlowRecordingError(takes);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Planned flow-compiler name, retained alongside the recording-oriented API. */
export const compileFlow = recordFlow;
