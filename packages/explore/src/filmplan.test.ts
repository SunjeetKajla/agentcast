import { describe, expect, it } from "vitest";
import type { SurveyPage } from "@agentcast/shared";
import { applyAnswer, planCandidates, ruleOut, rulesPlan } from "./filmplan";

const page = (path: string, live = 3, summary = path): SurveyPage => ({
  url: `https://acme.test${path}`,
  label: path.split("/").pop()!.replace(/-/g, " "),
  summary,
  text: "",
  status: "ok",
  live,
  signals: [],
});
const said = (id: string, tier: "demo" | "glimpse" | "skip", score = 4, covers: number[] = []) => ({
  id,
  tier,
  score,
  title: `Watch ${id}`,
  why: "Because.",
  outline: ["Open it", "Press play"],
  covers,
});

describe("what never reaches the model", () => {
  it("removes unreachable, company and repeated pages", () => {
    const { open, out } = ruleOut([
      page("/products/a", 3, "A"),
      page("/products/a-copy", 3, "A"),
      page("/trust-center"),
      page("/contact-us"),
      { ...page("/products/locked"), status: "gated" },
      { ...page("/products/broken"), status: "failed" },
    ]);
    expect(open.map((p) => p.label)).toEqual(["a"]);
    expect(out.map((i) => i.tier)).toEqual(Array(5).fill("skip"));
  });
});

describe("the model's plan", () => {
  const open = [page("/products/a"), page("/products/b"), page("/products/c")];

  it("orders demos by score and keeps agents off weak pages", () => {
    const plan = applyAnswer(open, [], ["x"], {
      pages: [said("p1", "demo", 3), said("p2", "demo", 5, [0]), said("p3", "demo", 2)],
    });
    expect(planCandidates(plan).map((c) => c.start_url)).toEqual([
      "https://acme.test/products/b",
      "https://acme.test/products/a",
    ]);
    expect(plan.items.find((i) => i.url.endsWith("/c"))?.tier).toBe("glimpse");
    expect(plan.uncovered).toEqual([]);
  });

  it("reports must-show items no demo covers, and ignores made-up pages", () => {
    const plan = applyAnswer(open, [], ["x", "y"], {
      pages: [said("p1", "demo", 4, [0, 9]), said("p99", "demo", 5, [1])],
    });
    expect(plan.items.some((i) => i.score === 5)).toBe(false);
    expect(plan.uncovered).toEqual(["y"]);
  });

  it("caps the number of agents", () => {
    const many = Array.from({ length: 8 }, (_, i) => page(`/products/p${i}`));
    const plan = applyAnswer(many, [], [], {
      pages: many.map((_, i) => said(`p${i + 1}`, "demo")),
    });
    expect(planCandidates(plan)).toHaveLength(5);
  });
});

it("still produces a plan when the model call fails", () => {
  const plan = rulesPlan([page("/products/a", 5), page("/products/b", 0)], [], []);
  expect(plan.by).toBe("rules");
  expect(planCandidates(plan).map((c) => c.start_url)).toEqual(["https://acme.test/products/a"]);
});
