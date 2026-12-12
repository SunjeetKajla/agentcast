import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { LlmUsage, jobPaths } from "@agentcast/shared";
import { readArtifact, writeArtifact } from "@agentcast/shared/node";
import type { Llm } from "@agentcast/llm";
import { meteredLlm } from "./usage";

const task = { prompt: "fixture", schema: z.object({}), tier: "fast" as const };

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "agentcast-usage-"));
  await writeArtifact(join(dir, jobPaths.llmUsage), LlmUsage, {
    schemaVersion: 1,
    input: 10,
    cached: 5,
    output: 1,
    limit: 100,
    calls: [],
  });
  const spend = async (t: any) => {
    await Promise.resolve();
    t.onUsage({ input: 60, cached: 50, output: 4, context: 0 });
    return {};
  };
  const json = vi.fn(spend);
  const agent = vi.fn(spend);
  return { dir, json, agent, llm: { json, agent } as unknown as Llm };
}

it("persists concurrent usage and stops browser agents after the budget", async () => {
  const { dir, llm, agent } = await setup();
  try {
    const notify = vi.fn();
    const results = await Promise.allSettled([
      meteredLlm(llm, dir, "discover", notify).agent(task as never),
      meteredLlm(llm, dir, "flow-runs", notify).agent(task as never),
    ]);
    expect(results.every((r) => r.status === "fulfilled")).toBe(true);
    const usage = await readArtifact(join(dir, jobPaths.llmUsage), LlmUsage);
    expect(usage).toMatchObject({ input: 130, cached: 105, output: 9, limit: 100 });
    expect(usage.calls).toHaveLength(2);
    await expect(
      meteredLlm(llm, dir, "flow-runs", notify).agent(task as never),
    ).rejects.toMatchObject({ code: "llm.budget" });
    expect(agent).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenCalledTimes(2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("never stops the judge, the script or a director revision", async () => {
  const { dir, llm, json, agent } = await setup();
  try {
    const notify = vi.fn();
    await meteredLlm(llm, dir, "discover", notify).agent(task as never);
    await meteredLlm(llm, dir, "discover", notify).agent(task as never);
    await meteredLlm(llm, dir, "flow-runs", notify).json(task as never);
    await meteredLlm(llm, dir, "script", notify).json(task as never);
    await meteredLlm(llm, dir, "direct", notify).agent(task as never);
    expect(json).toHaveBeenCalledTimes(2);
    expect(agent).toHaveBeenCalledTimes(3);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("stops one director pass at its limit, and gives a revision a fresh allowance", async () => {
  const { dir, llm, agent } = await setup();
  const before = process.env.AGENTCAST_LLM_DIRECTOR_BUDGET;
  process.env.AGENTCAST_LLM_DIRECTOR_BUDGET = "100";
  try {
    const notify = vi.fn();
    const first = meteredLlm(llm, dir, "direct", notify);
    await first.agent(task as never);
    await expect(first.agent(task as never)).rejects.toMatchObject({ code: "llm.budget" });
    await expect(first.agent(task as never)).rejects.toMatchObject({ code: "llm.budget" });
    expect(agent).toHaveBeenCalledTimes(2);
    await meteredLlm(llm, dir, "direct", notify).agent(task as never);
    expect(agent).toHaveBeenCalledTimes(3);
  } finally {
    if (before === undefined) delete process.env.AGENTCAST_LLM_DIRECTOR_BUDGET;
    else process.env.AGENTCAST_LLM_DIRECTOR_BUDGET = before;
    await rm(dir, { recursive: true, force: true });
  }
});
