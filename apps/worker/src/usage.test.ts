import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { LlmUsage, jobPaths } from "@agentcast/shared";
import { readArtifact, writeArtifact } from "@agentcast/shared/node";
import type { Llm } from "@agentcast/llm";
import { meteredLlm } from "./usage";

it("persists concurrent usage across stages and prevents further calls after the budget", async () => {
  const dir = await mkdtemp(join(tmpdir(), "agentcast-usage-"));
  try {
    await writeArtifact(join(dir, jobPaths.llmUsage), LlmUsage, {
      schemaVersion: 1,
      input: 10,
      cached: 5,
      output: 1,
      limit: 100,
      calls: [],
    });
    const json = vi.fn(async (task: any) => {
      await Promise.resolve();
      task.onUsage({ input: 60, cached: 50, output: 4, context: 0 });
      return {};
    });
    const llm = { json } as unknown as Llm;
    const notify = vi.fn();
    const task = {
      prompt: "fixture",
      schema: z.object({}),
      tier: "fast" as const,
    };
    const results = await Promise.allSettled([
      meteredLlm(llm, dir, "discover", notify).json(task),
      meteredLlm(llm, dir, "flow-runs", notify).json(task),
    ]);
    expect(results.every((r) => r.status === "fulfilled")).toBe(true);
    const usage = await readArtifact(join(dir, jobPaths.llmUsage), LlmUsage);
    expect(usage).toMatchObject({
      input: 130,
      cached: 105,
      output: 9,
      limit: 100,
    });
    expect(usage.calls).toHaveLength(2);
    await expect(
      meteredLlm(llm, dir, "script", notify).json(task),
    ).rejects.toMatchObject({ code: "llm.budget" });
    expect(json).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenCalledTimes(2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
