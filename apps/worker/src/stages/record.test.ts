import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FlowsFile,
  ProductionReview,
  JobConfig,
  Timeline,
  jobPaths,
  type Flow,
} from "@agentcast/shared";
import {
  FIXTURE_JOB_DIR,
  readArtifact,
  writeArtifact,
} from "@agentcast/shared/node";
import {
  FlowRecordingError,
  type FlowOptions,
  type FlowRecording,
} from "@agentcast/recorder";
import type { StageContext } from "../context";
import { makeRecord } from "./record";

const exec = promisify(execFile);
let dir: string;
let ctx: StageContext;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "agentcast-record-stage-"));
  vi.stubEnv("AGENTCAST_STAGE_MODE", "real");
  const io: Pick<StageContext, "read" | "write" | "path"> = {
    read: (file, schema) => readArtifact(join(dir, file), schema),
    write: (file, schema, data) => writeArtifact(join(dir, file), schema, data),
    path: (file) => join(dir, file),
  };
  ctx = {
    ...io,
    jobId: "job_test",
    dir,
    config: JobConfig.parse({
      url: "https://demoboard.vercel.app/",
      variants: { aspects: ["16x9"], langs: ["en"], formFactors: ["desktop"] },
    }),
    signal: new AbortController().signal,
    artifact: vi.fn(),
    progress: vi.fn(),
    log: vi.fn(),
  } as unknown as StageContext;
  await mkdir(dirname(ctx.path(jobPaths.flows)), { recursive: true });
  await copyFile(
    join(FIXTURE_JOB_DIR, jobPaths.flows),
    ctx.path(jobPaths.flows),
  );
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

/** Both fixture flows approved, export first. */
async function approveBoth() {
  const file = await ctx.read(jobPaths.flows, FlowsFile);
  file.flows = file.flows
    .map((flow) => ({
      ...flow,
      selected: true,
      rank: flow.id === "flow-export" ? 1 : 2,
    }))
    .reverse();
  await ctx.write(jobPaths.flows, FlowsFile, file);
}

/** A stand-in for recordFlow: the fixture recording and timeline, relabelled for the flow. */
function fakeFilm(fail: string[] = []) {
  return vi.fn(async (flow: Flow, options: FlowOptions) => {
    if (fail.includes(flow.id))
      throw new FlowRecordingError([
        { attempt: 1, status: "failed", stepId: "s1", reason: "no match" },
      ]);
    await copyFile(
      join(FIXTURE_JOB_DIR, jobPaths.recording("desktop")),
      options.outputPath,
    );
    const fixture = await readArtifact(
      join(FIXTURE_JOB_DIR, jobPaths.timeline("desktop")),
      Timeline,
    );
    const timeline = {
      ...fixture,
      flows: [{ flowId: flow.id, in: 0, out: fixture.duration }],
      events: fixture.events.map((e) => ({ ...e, flowId: flow.id })),
      dead: [[1, 2]] as [number, number][],
    };
    return { path: options.outputPath, timeline } as FlowRecording;
  });
}

async function seconds(file: string) {
  const { stdout } = await exec("ffprobe", [
    ...["-v", "error", "-show_entries", "format=duration"],
    ...["-of", "csv=p=0", file],
  ]);
  return Number(stdout);
}

describe("record stage", () => {
  it("films approved flows in rank order and joins them into one recording and timeline", async () => {
    await approveBoth();
    const film = fakeFilm();
    await makeRecord({ recordFlow: film })(ctx);

    expect(film.mock.calls.map(([flow]) => flow.id)).toEqual([
      "flow-export",
      "flow-template",
    ]);
    expect(film.mock.calls[0]![1].replayPlanPath).toBe(
      ctx.path(jobPaths.replayPlan),
    );
    const timeline = await ctx.read(jobPaths.timeline("desktop"), Timeline);
    expect(timeline.duration).toBe(12);
    expect(timeline.flows).toEqual([
      { flowId: "flow-export", in: 0, out: 6 },
      { flowId: "flow-template", in: 6, out: 12 },
    ]);
    expect(timeline.dead).toEqual([
      [1, 2],
      [7, 8],
    ]);
    const second = timeline.events.filter((e) => e.flowId === "flow-template");
    expect(second[0]!.t).toBeGreaterThanOrEqual(6);
    const cursor = second.find((e) => e.cursor)?.cursor;
    if (cursor) expect(cursor.t0).toBeGreaterThanOrEqual(6);

    const video = ctx.path(jobPaths.recording("desktop"));
    expect(await seconds(video)).toBeCloseTo(12, 0);
    expect(ctx.artifact).toHaveBeenCalledWith(jobPaths.recording("desktop"));
    expect(ctx.artifact).toHaveBeenCalledWith(jobPaths.replayPlan);
    expect(await readdir(ctx.path("record/desktop/takes"))).toContain(
      "take-1.checkpoint.json",
    );
  });

  it("skips a flow whose takes all fail and keeps the rest", async () => {
    await approveBoth();
    await makeRecord({ recordFlow: fakeFilm(["flow-export"]) })(ctx);
    expect(await ctx.read(jobPaths.productionReview,ProductionReview)).toMatchObject({limited:true,missing:["flow-export"],recorded:["flow-template"]});
    const timeline = await ctx.read(jobPaths.timeline("desktop"), Timeline);
    expect(timeline.flows).toEqual([
      { flowId: "flow-template", in: 0, out: 6 },
    ]);
    expect(ctx.log).toHaveBeenCalledWith(
      expect.stringContaining("Skipped"),
      "warn",
    );
  });

  it("reuses successful takes after a later flow fails instead of filming them twice", async () => {
    await approveBoth();
    const film = fakeFilm(["flow-export"]);
    const run = makeRecord({ recordFlow: film });
    await run(ctx);
    await run(ctx);
    expect(
      film.mock.calls.filter(([flow]) => flow.id === "flow-template"),
    ).toHaveLength(1);
    expect(
      film.mock.calls.filter(([flow]) => flow.id === "flow-export"),
    ).toHaveLength(2);
    const timeline = await ctx.read(jobPaths.timeline("desktop"), Timeline);
    expect(timeline.flows).toEqual([
      { flowId: "flow-template", in: 0, out: 6 },
    ]);
  });

  it("films every flow again at 4/3 when one can't be screencast smoothly at 2×", async () => {
    await approveBoth();
    const ok = fakeFilm();
    // flow-template stalls at 2× (a heavy page), and films fine at 4/3.
    const film = vi.fn(async (flow: Flow, options: FlowOptions) => {
      if (flow.id === "flow-template" && options.browser?.deviceScaleFactor === 2)
        throw new FlowRecordingError([
          { attempt: 3, status: "failed", reason: "Live recording failed stall checks after 1 take(s) (p95 90 ms)" },
        ]);
      return ok(flow, options);
    });
    await makeRecord({ recordFlow: film })(ctx);

    expect(film.mock.calls.map(([flow, o]) => [flow.id, o.browser?.deviceScaleFactor])).toEqual([
      ["flow-export", 2],
      ["flow-template", 2],
      ["flow-export", 4 / 3],
      ["flow-template", 4 / 3],
    ]);
    const timeline = await ctx.read(jobPaths.timeline("desktop"), Timeline);
    expect(timeline.flows.map((f) => f.flowId)).toEqual(["flow-export", "flow-template"]);
    expect(ctx.log).toHaveBeenCalledWith(expect.stringContaining("1920 px wide"), "warn");
    // A lighter resolution must pass the same checks; failed takes are never promoted.
    expect(film.mock.calls.map(([, o]) => o.acceptUneven)).toEqual([false, false, false, false]);
  });

  it("does not turn cancellation into a recoverable failed flow", async () => {
    const controller = new AbortController();
    const film = vi.fn(async () => {
      controller.abort(new Error("User cancelled"));
      throw controller.signal.reason;
    });
    await expect(
      makeRecord({ recordFlow: film })({ ...ctx, signal: controller.signal }),
    ).rejects.toThrow("User cancelled");
    expect(film).toHaveBeenCalledTimes(1);
    expect(ctx.artifact).not.toHaveBeenCalled();
  });

  it("skips known failed rehearsals even if an older review selected them", async () => {
    await approveBoth();
    const file = await ctx.read(jobPaths.flows, FlowsFile);
    file.flows.find((flow) => flow.id === "flow-export")!.rehearsal = {
      ok: false,
      reason: "Blocked",
    };
    await ctx.write(jobPaths.flows, FlowsFile, file);
    const film = fakeFilm();
    await makeRecord({ recordFlow: film })(ctx);
    expect(film.mock.calls.map(([flow]) => flow.id)).toEqual(["flow-template"]);
  });

  it("fails when no approved flow can be recorded", async () => {
    await expect(
      makeRecord({ recordFlow: fakeFilm(["flow-template"]) })(ctx),
    ).rejects.toThrow(/None of the approved flows/);
  });

  it("fails when nothing was approved", async () => {
    const file = await ctx.read(jobPaths.flows, FlowsFile);
    file.flows = file.flows.map((flow) => ({ ...flow, selected: false }));
    await ctx.write(jobPaths.flows, FlowsFile, file);
    await expect(makeRecord({ recordFlow: fakeFilm() })(ctx)).rejects.toThrow(
      /No approved flows/,
    );
  });
});

it("films a flow Live can't keep up with in Studio instead of accepting uneven footage", async () => {
  const ok = fakeFilm();
  const film = vi.fn(async (flow: Flow, options: FlowOptions) => {
    if (options.captureMode !== "studio") throw new FlowRecordingError([{ attempt: 1, status: "failed", reason: "Live recording failed stall checks" }]);
    return ok(flow, options);
  });
  await makeRecord({ recordFlow: film })(ctx);
  expect(film.mock.calls.every(([, o]) => o.acceptUneven === false)).toBe(true);
  expect(film.mock.calls.map(([, o]) => o.captureMode)).toEqual(["live", "live", "studio"]);
  // Studio doesn't depend on paint speed, so it films at full sharpness again.
  expect(film.mock.calls.at(-1)![1].browser?.deviceScaleFactor).toBe(2);
  const { CaptureReport, EvidenceFile } = await import("@agentcast/shared");
  const report = await ctx.read(jobPaths.captureReport, CaptureReport);
  expect(report.flows[0]).toMatchObject({ strategy: "studio", dpr: 2 });
  expect((await ctx.read(jobPaths.evidence, EvidenceFile)).moments.every((m) => m.capture === "studio")).toBe(true);
});

it("films every flow in Studio when the job asks for it, without probing", async () => {
  ctx = { ...ctx, config: { ...ctx.config, recordMode: "studio" } };
  const probe = vi.fn();
  const film = vi.fn(fakeFilm());
  await makeRecord({ recordFlow: film, probe })(ctx);
  expect(probe).not.toHaveBeenCalled();
  expect(film.mock.calls.map(([, o]) => o.captureMode)).toEqual(film.mock.calls.map(() => "studio"));
  expect(film.mock.calls.every(([, o]) => o.browser?.deviceScaleFactor === 2)).toBe(true);
  const { CapturePlan, CaptureReport } = await import("@agentcast/shared");
  expect((await ctx.read(jobPaths.capturePlan, CapturePlan)).strategy).toBe("studio");
  expect((await ctx.read(jobPaths.captureReport, CaptureReport)).flows.every((f) => f.strategy === "studio")).toBe(true);
});
