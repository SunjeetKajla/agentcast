import { LlmUsage, jobPaths } from "@agentcast/shared";
import { readArtifact, writeArtifact } from "@agentcast/shared/node";
import { LlmError, type Llm, type TokenUsage } from "@agentcast/llm";
import { join } from "node:path";

const ledgers = new Map<
  string,
  Promise<{ data: LlmUsage; writes: Promise<unknown> }>
>();
const DEFAULT_BUDGET = 1_200_000;
/**
 * Browser agents share the job's budget: they are the open-ended spend. The judge and the script
 * are never stopped, or finished footage would be stranded. The director has its own limit per
 * pass, below, so a revision someone asks for always gets a fresh allowance.
 */
const EXPLORING = new Set(["discover", "flow-runs"]);
/** A first pass and one follow-up (each resumed call replays the session), so one edit can't outspend the job. Each revision gets its own. */
const DEFAULT_DIRECTOR_BUDGET = 1_100_000;
const directorBudget = () => {
  const value = Number(process.env.AGENTCAST_LLM_DIRECTOR_BUDGET || DEFAULT_DIRECTOR_BUDGET);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_DIRECTOR_BUDGET;
};
const directorStop = () =>
  new LlmError("llm.budget", "This edit reached its director token budget. Keeping the last checked edit.");
const explored = (usage: LlmUsage) =>
  usage.calls
    .filter((c) => c.kind === "agent" && EXPLORING.has(c.stage))
    .reduce((sum, c) => sum + c.input, 0);

/** Share one ledger across stages and simultaneous calls; reload from disk after worker restart. */
export function meteredLlm(
  llm: Llm,
  dir: string,
  stage: string,
  notify: () => void,
): Llm {
  const file = join(dir, jobPaths.llmUsage);
  let directorSpent = 0;
  const ledgerFor = () => {
    if (!ledgers.has(dir))
      ledgers.set(
        dir,
        (async () => {
          const value = Number(
            process.env.AGENTCAST_LLM_INPUT_BUDGET || DEFAULT_BUDGET,
          );
          const limit = Number.isFinite(value) && value > 0 ? value : DEFAULT_BUDGET;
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
    const browsing = kind === "agent" && EXPLORING.has(stage);
    if (browsing && explored(ledger.data) >= ledger.data.limit)
      throw new LlmError(
        "llm.budget",
        "This job reached its exploration token budget. Continuing with the flows already found.",
      );
    if (stage === "direct" && directorSpent >= directorBudget()) throw directorStop();
    const started = performance.now(),
      total = { input: 0, cached: 0, output: 0 };
    let status: "done" | "failed" = "failed";
    const onUsage = (u: TokenUsage) => {
      for (const key of ["input", "cached", "output"] as const) {
        total[key] += u[key];
        ledger.data[key] += u[key];
      }
      task.onUsage?.(u);
      if (stage === "direct") {
        directorSpent += u.input;
        // Thrown inside the CLI's output handler, which ends the run.
        if (directorSpent >= directorBudget()) throw directorStop();
      }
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
