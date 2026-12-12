import { expect, it } from "vitest";
import { ARTIFACTS, FilmIntent, FilmPlan, jobPaths } from "./index.ts";

it("keeps creative film intent separate from the approved exploration plan", () => {
  const intent = { schemaVersion: 1, premise: "Show a real result", approach: "demonstration", moments: [], limitations: [] };
  const plan = { schemaVersion: 1, by: "rules", items: [], uncovered: [] };
  const schemaAt = (path: string) => ARTIFACTS.filter((a) => a.pattern.test(path));
  expect(jobPaths.filmIntent).not.toBe(jobPaths.filmPlan);
  expect(schemaAt(jobPaths.filmIntent)).toHaveLength(1);
  expect(schemaAt(jobPaths.filmPlan)).toHaveLength(1);
  expect(schemaAt(jobPaths.filmIntent)[0]!.schema.parse(intent)).toEqual(FilmIntent.parse(intent));
  expect(schemaAt(jobPaths.filmPlan)[0]!.schema.parse(plan)).toEqual(FilmPlan.parse(plan));
  expect(schemaAt(jobPaths.filmIntent)[0]!.schema.safeParse(plan).success).toBe(false);
  expect(schemaAt(jobPaths.filmPlan)[0]!.schema.safeParse(intent).success).toBe(false);
});
