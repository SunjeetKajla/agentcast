import type { z } from "zod";
import { BrowserTraceStep, type Step } from "@agentcast/shared";

/** Only a repeated, identical condition wait can resolve an earlier timed-out wait. */
export function resolveConditionWaits(
  trace: z.infer<typeof BrowserTraceStep>[],
  step: Step,
) {
  if (step.action !== "wait" || !step.expect?.length) return;
  for (const earlier of trace) {
    if (
      earlier.action !== "wait" ||
      earlier.outcome !== "unverified" ||
      earlier.execution !== "confirmed" ||
      !earlier.expect?.length ||
      earlier.expect.some((e) => e.type === "changed")
    )
      continue;
    if (
      earlier.expect.every((e) =>
        step.expect!.some(
          (check) => JSON.stringify(check) === JSON.stringify(e),
        ),
      )
    ) {
      earlier.outcome = "verified";
      earlier.resolvedBy = trace.length + 1;
    }
  }
}
