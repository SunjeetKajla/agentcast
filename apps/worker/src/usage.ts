import { LlmUsage, jobPaths } from "@agentcast/shared";
import { readArtifact, writeArtifact } from "@agentcast/shared/node";
import { LlmError, type Llm, type TokenUsage } from "@agentcast/llm";
import { join } from "node:path";

const ledgers = new Map<
  string,
  Promise<{ data: LlmUsage; writes: Promise<unknown> }>
>();
/** Share one ledger across stages and simultaneous calls; reload from disk after worker restart. */
export function meteredLlm(
  llm: Llm,
  dir: string,
  stage: string,
  notify: () => void,
): Llm {
  const file = join(dir, jobPaths.llmUsage);
  const ledgerFor = () => {
    if (!ledgers.has(dir))
      ledgers.set(
        dir,
        (async () => {
          const value = Number(
            process.env.AGENTCAST_LLM_INPUT_BUDGET || 1_000_000,
          );
          const limit = Number.isFinite(value) && value > 0 ? value : 1_000_000;
          const data = await readArtifact(file, LlmUsage).catch((error) => {
            if (error.cause?.code !== "ENOENT") throw error;
            return LlmUsage.parse({
              schemaVersion: 1,
              input: 0,
              cached: 0,
              output: 0,
              limit,
              calls: [],
            });
          });
          return { data, writes: Promise.resolve() };
        })(),
      );
    return ledgers.get(dir)!;
  };
  const invoke = async <T extends { onUsage?: (usage: TokenUsage) => void }, R>(
    kind: "json" | "agent",
    task: T,
    call: (metered: T) => Promise<R>,
  ): Promise<R> => {
    const ledger = await ledgerFor();
    if (ledger.data.input >= ledger.data.limit)
      throw new LlmError(
        "llm.budget",
        "This job reached its input-token budget. Review the saved footage before starting more model work.",
      );
    const started = performance.now(),
      total = { input: 0, cached: 0, output: 0 };
    let status: "done" | "failed" = "failed";
    const onUsage = (u: TokenUsage) => {
      for (const key of ["input", "cached", "output"] as const) {
        total[key] += u[key];
        ledger.data[key] += u[key];
      }
      task.onUsage?.(u);
      // Both CLIs may report only after completing a turn. Preserve the result
      // already paid for; the next invocation is rejected by the check above.
    };
    try {
      const result = await call({ ...task, onUsage });
      status = "done";
      return result;
    } finally {
      ledger.data.calls.push({
        stage,
        kind,
        ...total,
        elapsedMs: performance.now() - started,
        status,
      });
      ledger.writes = ledger.writes.then(() =>
        writeArtifact(file, LlmUsage, ledger.data),
      );
      await ledger.writes;
      notify();
    }
  };
  return {
    ...llm,
    json: (task, onEvent) =>
      invoke("json", task, (metered) => llm.json(metered, onEvent)),
    agent: (task, onEvent) =>
      invoke("agent", task, (metered) => llm.agent(metered, onEvent)),
  };
}
