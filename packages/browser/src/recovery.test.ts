import { expect, it } from "vitest";
import { BrowserTraceStep } from "@agentcast/shared";
import { resolveConditionWaits } from "./recovery";

it("resolves only an executed wait for the identical explicit condition", () => {
  const expectReady = [
    { type: "text" as const, text: "Ready", match: "exact" as const },
  ];
  const trace = ["wait", "click", "wait", "wait"].map((action, i) =>
    BrowserTraceStep.parse({
      action,
      result_url_path: "/",
      execution: i === 2 ? "uncertain" : "confirmed",
      outcome: "unverified",
      expect: i === 3 ? [{ type: "changed" }] : expectReady,
    }),
  );
  resolveConditionWaits(trace, {
    id: "s5",
    action: "wait",
    expect: [{ type: "text", text: "Other", match: "exact" }],
  });
  expect(trace.every((s) => s.outcome === "unverified")).toBe(true);
  resolveConditionWaits(trace, {
    id: "s5",
    action: "wait",
    expect: expectReady,
  });
  expect(trace[0]).toMatchObject({ outcome: "verified", resolvedBy: 5 });
  expect(
    trace.slice(1).every((s) => s.outcome === "unverified" && !s.resolvedBy),
  ).toBe(true);
});
