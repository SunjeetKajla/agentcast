import { z } from "zod";

/** One product page opened in local Chrome, with no model involved. Text is untrusted page data. */
export const SurveyPage = z.object({
  url: z.url(),
  label: z.string(),
  summary: z.string().max(320).default(""),
  /** The start of the page's main text. */
  text: z.string().max(1200).default(""),
  /** `gated`: sign-in or a block stopped it. `failed`: it did not load. */
  status: z.enum(["ok", "gated", "failed"]),
  /** Strength of the live controls found on the page; 0 means nothing to operate. */
  live: z.number().int().nonnegative(),
  /** Which kinds of live control were found (input, play, choice, ...). */
  signals: z.array(z.string()),
  /** Job-relative screenshot, absent for signed-in sessions. */
  capture: z.string().optional(),
});
export type SurveyPage = z.infer<typeof SurveyPage>;

export const SiteSurvey = z.object({
  schemaVersion: z.literal(1),
  pages: z.array(SurveyPage).max(32),
});
export type SiteSurvey = z.infer<typeof SiteSurvey>;

export const FilmPlanItem = z.object({
  url: z.url(),
  label: z.string(),
  /** What a viewer watches happen. */
  title: z.string(),
  /** demo: gets a browser agent. glimpse: only the wall of pages. skip: stays out of the film. */
  tier: z.enum(["demo", "glimpse", "skip"]),
  score: z.number().min(0).max(5),
  why: z.string(),
  outline: z.array(z.string()),
  /** Indexes into the creative brief's mustShow. */
  covers: z.array(z.number().int().nonnegative()),
  capture: z.string().optional(),
});
export type FilmPlanItem = z.infer<typeof FilmPlanItem>;

/** What to film, decided before any browser agent runs; demos first, in the order agents take them. */
export const FilmPlan = z.object({
  schemaVersion: z.literal(1),
  by: z.enum(["model", "rules"]),
  items: z.array(FilmPlanItem).max(40),
  /** Must-show items no demo covers. */
  uncovered: z.array(z.string()),
});
export type FilmPlan = z.infer<typeof FilmPlan>;
