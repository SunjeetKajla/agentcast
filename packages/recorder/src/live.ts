import { access, mkdir, mkdtemp, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  withRecorderBrowser,
  type RecorderBrowser,
  type RecorderBrowserOptions,
} from "./browser.ts";
import {
  encodeCfrMp4,
  type EncodedVideo,
  type EncodingOptions,
} from "./encode.ts";
import {
  startScreencast,
  type CaptureOptions,
  type Screencast,
} from "./screencast.ts";
import {
  alignFrames,
  checkStalls,
  STALL,
  type MotionWindow,
  type StallReport,
} from "./timing.ts";
import type { GpuInfo } from "./gpu.ts";
import {
  diagnoseCapture,
  trackNavigation,
  type CaptureDiagnostic,
  type NavigationInterval,
} from "./diagnostics.ts";

export interface LiveControls extends RecorderBrowser {
  /** State-sequence capture only: commit the page after verified settling. */
  captureState?(): Promise<void>;
  attempt: number;
  signal: AbortSignal;
  /** Scene time in milliseconds, matching the source video. */
  now(): number;
  /** Studio only: wait `ms` of scene time (the page's clock), not wall time. */
  sleep?(ms: number): Promise<void>;
  /** Mark scrolling/animation phases; exclude static holds, resolution and loading waits. */
  motion<T>(run: () => Promise<T>): Promise<T>;
  /** Register measured animation windows without including their static settle tail. */
  markMotion(startMs: number, endMs: number): void;
  /** Assign subsequent capture/lifecycle evidence to a sanitized flow step. */
  markStep?(stepId: string): void;
}

export interface LiveOptions {
  outputPath: string;
  browser?: RecorderBrowserOptions;
  /** Runs before capture on every fresh take: navigate, restore/reset app data, settle. */
  prepare?: (
    session: RecorderBrowser,
    attempt: number,
    signal: AbortSignal,
  ) => Promise<void>;
  maxTakes?: number;
  /** Per take: launching the browser, prepare and the recorded flow (default 120 s). Encoding has its own limit (encoding.timeoutMs). */
  timeoutMs?: number;
  signal?: AbortSignal;
  capture?: Pick<
    CaptureOptions,
    "quality" | "maxQueueBytes" | "firstFrameTimeoutMs"
  >;
  encoding?: Omit<EncodingOptions, "signal">;
  /** Keep a take that failed the stall checks when this says so; its `stall.status` stays "failed". */
  acceptStall?: (stall: StallReport) => boolean;
}

export interface LiveRecording extends EncodedVideo {
  mode: "live" | "studio" | "states";
  sourceDurationMs: number;
  sourceFrameCount: number;
  stall: StallReport;
  takes: LiveTake[];
  gpu: GpuInfo;
}

export interface LiveTake {
  attempt: number;
  stall: StallReport;
  diagnostics?: CaptureDiagnostic[];
  navigation?: NavigationInterval[];
}

export class LiveStallError extends Error {
  readonly kind = "capture-stall";
  readonly retryable = true;
  get diagnostics() {
    return this.takes.at(-1)?.diagnostics ?? [];
  }
  get navigation() {
    return this.takes.at(-1)?.navigation ?? [];
  }
  get stepId() {
    return this.diagnostics.find((d) => d.kind === "capture-stall")?.stepId;
  }
  constructor(
    public readonly takes: LiveTake[],
  ) {
    const last = takes.at(-1)?.stall;
    super(
      `Live recording failed stall checks after ${takes.length} take(s)` +
        (last
          ? ` (longest frame gap ${Math.round(last.maxGapMs)} ms, p95 ${Math.round(last.p95GapMs)} ms, ${last.effectiveFps.toFixed(1)} fps while moving; limits: gaps under ${STALL.maxGapMs} ms, one over ${STALL.hitchMs} ms per ${STALL.hitchEveryMs / 1000} s of motion, p95 ${STALL.p95GapMs} ms)`
          : ""),
    );
    this.name = "LiveStallError";
  }
}

async function interruptible<T>(
  work: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** A callback must be replayable: quality failures retry the entire take, at most three times. */
export async function recordLive(
  options: LiveOptions,
  run: (controls: LiveControls) => Promise<void>,
): Promise<LiveRecording> {
  const maxTakes = options.maxTakes ?? 3;
  const timeoutMs = options.timeoutMs ?? 120_000;
  if (
    !Number.isInteger(maxTakes) ||
    maxTakes < 1 ||
    maxTakes > 3 ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0
  )
    throw new Error("Live recording needs 1–3 takes and a positive timeout");
  const outputPath = resolve(options.outputPath);
  if (!outputPath.toLowerCase().endsWith(".mp4"))
    throw new Error("Live output must be an .mp4 file");
  await access(outputPath).then(
    () => {
      throw new Error("Recording output already exists");
    },
    (error) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    },
  );
  await mkdir(dirname(outputPath), { recursive: true });
  const takes: LiveRecording["takes"] = [];
  // The first take finds a working GPU backend; retakes start there instead of re-running the cascade.
  let browserOptions = options.browser ?? {};
  for (let attempt = 1; attempt <= maxTakes; attempt++) {
    options.signal?.throwIfAborted();
    const directory = await mkdtemp(
      join(dirname(outputPath), ".agentcast-live-"),
    );
    const deadline = new AbortController();
    const timer = setTimeout(
      () => deadline.abort(new Error("Live take timed out")),
      timeoutMs,
    );
    const signal = options.signal
      ? AbortSignal.any([options.signal, deadline.signal])
      : deadline.signal;
    let capture: Screencast | undefined;
    try {
      const result = await withRecorderBrowser(
        { ...browserOptions, signal },
        async (session) => {
          signal.throwIfAborted();
          if (options.prepare)
            await interruptible(
              options.prepare(session, attempt, signal),
              signal,
            );
          const viewport = session.page.viewportSize();
          if (!viewport)
            throw new Error("Live recording requires a fixed viewport");
          // The DPR we configured, not window.devicePixelRatio: page scripts can redefine that.
          const dpr = session.deviceScaleFactor;
          const starting = startScreencast(session.page, {
            ...options.capture,
            directory,
            maxWidth: Math.round(viewport.width * dpr),
            maxHeight: Math.round(viewport.height * dpr),
            expectedSize: {
              width: Math.round(viewport.width * dpr),
              height: Math.round(viewport.height * dpr),
            },
          });
          try {
            capture = await interruptible(starting, signal);
          } catch (error) {
            await session.close().catch(() => {});
            await starting
              .then(
                (handle) => handle.stop(),
                () => {},
              )
              .catch(() => {});
            throw error;
          }
          const windows: MotionWindow[] = [];
          const now = () => performance.now() - capture!.startedAtMs;
          let stepId: string | undefined;
          const steps: (MotionWindow & { stepId: string })[] = [];
          const navigation = trackNavigation(session.page, now, () => stepId);
          const onNewPage = () =>
            deadline.abort(
              new Error("Live capture requires one page; a new tab was opened"),
            );
          session.context.on("page", onNewPage);
          try {
            await interruptible(
              Promise.race([
                run({
                  ...session,
                  attempt,
                  signal,
                  now,
                  markStep: (id) => {
                    const at = now();
                    if (steps.length) steps[steps.length - 1]!.endMs = at;
                    stepId = id;
                    steps.push({ stepId: id, startMs: at, endMs: at });
                  },
                  markMotion: (startMs, endMs) => {
                    if (
                      !Number.isFinite(startMs) ||
                      !Number.isFinite(endMs) ||
                      startMs < 0 ||
                      endMs < startMs ||
                      endMs > now() + 1
                    )
                      throw new Error("Invalid measured motion window");
                    windows.push({ startMs, endMs });
                  },
                  motion: async (work) => {
                    const startMs = now();
                    try {
                      return await work();
                    } finally {
                      windows.push({ startMs, endMs: now() });
                    }
                  },
                }),
                capture.failure,
              ]),
              signal,
            );
            const recorded = await capture.stop();
            const frames = alignFrames(recorded.frames, recorded.startedAtMs);
            const stall = checkStalls(
              frames.map((frame) => frame.sceneMs),
              windows,
              recorded.durationMs,
            );
            if (steps.length) steps[steps.length - 1]!.endMs = recorded.durationMs;
            const evidence = navigation.snapshot(recorded.durationMs);
            const diagnostics = diagnoseCapture(
              frames.map((frame) => frame.sceneMs), windows,
              recorded.durationMs, stall, evidence, steps,
            );
            takes.push({ attempt, stall, diagnostics, navigation: evidence });
            return { recorded, stall, gpu: session.gpu };
          } finally {
            navigation.dispose();
            session.context.off("page", onNewPage);
            // Drain capture before closing its page, including when cancellation
            // wins the race, so intentional shutdown cannot reject orphaned work.
            await capture.stop().catch(() => {});
          }
        },
      );
      // Capture is over: the take deadline stops here. Encoding a long take on the CPU can take
      // longer than the flow did, so it runs under its own limit and only the caller can cancel it.
      clearTimeout(timer);
      browserOptions = { ...browserOptions, gpu: result.gpu.backend };
      if (
        result.stall.status === "failed" &&
        !options.acceptStall?.(result.stall)
      )
        continue;
      const video = await encodeCfrMp4(result.recorded, outputPath, {
        ...options.encoding,
        signal: options.signal,
      });
      return {
        ...video,
        mode: "live",
        sourceDurationMs: result.recorded.durationMs,
        sourceFrameCount: result.recorded.frames.length,
        stall: result.stall,
        takes,
        gpu: result.gpu,
      };
    } finally {
      clearTimeout(timer);
      await capture?.stop().catch(() => {});
      await rm(directory, { recursive: true, force: true });
    }
  }
  throw new LiveStallError(takes);
}
