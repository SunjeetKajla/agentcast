import { expect, it, vi } from "vitest";
import { JobConfig, PreviewQuality, jobPaths } from "@agentcast/shared";
import type { StageContext } from "../context";
import { checkPreview } from "./preview";

it("persists failed quality, blocks automatic delivery and allows explicit human review", async () => {
  const write = vi.fn(async (_file, schema, data) => schema.parse(data));
  const ctx = {
    config: JobConfig.parse({ url: "https://example.com", autopilot: true }),
    write,
    log: vi.fn(),
  } as unknown as StageContext;
  const measure = {
    seconds: 20,
    still: 8,
    stillShare: 0.4,
    stillShareExEnd: 0.4,
    lufs: -14,
    silence: 0,
    cuts: 4,
  };
  await expect(checkPreview(ctx, measure)).rejects.toThrow(
    "Preview needs revision",
  );
  expect(write).toHaveBeenCalledWith(
    jobPaths.previewQuality,
    PreviewQuality,
    expect.objectContaining({ passed: false, stillShare: 0.4 }),
  );
  ctx.config.autopilot = false;
  await expect(checkPreview(ctx, measure)).resolves.toBeUndefined();
  ctx.config.autopilot = true;
  await expect(
    checkPreview(ctx, { ...measure, stillShareExEnd: 0.03, lufs: -13.8 }),
  ).resolves.toBeUndefined();
  await expect(checkPreview(ctx, undefined)).rejects.toThrow(
    "measurement failed",
  );
  await expect(
    checkPreview(ctx, { ...measure, stillShareExEnd: 0, lufs: undefined }),
  ).rejects.toThrow("Audio loudness");
});
