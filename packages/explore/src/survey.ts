import type { CoverageReport, Flow, SurveyPage } from "@agentcast/shared";
import { Candidate } from "./agent";
import { coverageArea, coverageUrl, routeRank } from "./coverage";
import type { PageFacts } from "./tour";

// The product map (PRD §9.2): every product page is opened in local Chrome and its live controls
// counted, so agents are spent only where there is something to operate. No model is involved.

export const SURVEY_PAGES = 20;
/** A film holds at most this many flows; replaying more buys nothing. */
export const FILM_FLOWS = 4;

export type ControlCounts = {
  input: number;
  file: number;
  play: number;
  choice: number;
  tab: number;
  action: number;
  demo: number;
};

const WEIGHTS: Array<[keyof ControlCounts, number, number]> = [
  ["input", 1, 3],
  ["demo", 1, 2],
  ["action", 1, 2],
  ["file", 1, 2],
  ["play", 1, 2],
  ["choice", 1, 1],
  ["tab", 2, 1],
];

/** How much a page offers to operate, and which kinds of control gave it that. */
export function liveScore(counts: ControlCounts): {
  live: number;
  signals: string[];
} {
  const hits = WEIGHTS.filter(([kind, least]) => counts[kind] >= least);
  return {
    live: hits.reduce((sum, [, , weight]) => sum + weight, 0),
    signals: hits.map(([kind]) => kind),
  };
}

/** The product pages worth opening, in inventory order (product routes first). */
export function surveyTargets(report: CoverageReport, max = SURVEY_PAGES) {
  return report.paths
    .filter((p) => new URL(p.url).pathname !== "/" && routeRank(p.url) < 2)
    .slice(0, max)
    .map((p) => p.url);
}

/** "/apis/speech-to-text" reads as "speech to text". */
export function pathLabel(url: string): string {
  const { pathname, hostname } = new URL(url);
  const last = pathname.split("/").filter(Boolean).pop();
  return (last ?? hostname).replace(/[-_]+/g, " ");
}

/** Without a survey, links whose words promise something to operate stand in for it. */
export function entranceGuesses(facts: PageFacts): SurveyPage[] {
  const out = new Map<string, SurveyPage>();
  for (const link of facts.links) {
    const url = coverageUrl(link.href, facts.url, link.text);
    if (!url || new URL(url).pathname === "/" || routeRank(url) === 2) continue;
    if (!/playground|demo|interactive|canvas|editor|builder|templates/i.test(`${url} ${link.text}`)) continue;
    out.set(url, { url, label: link.text || pathLabel(url), summary: "", text: "", status: "ok", live: 2, signals: [] });
  }
  return [...out.values()];
}

const STOP = new Set(
  "a an and the or of for to in on with into from its it is are be as at by that this their your becoming using".split(
    " ",
  ),
);
/** Word starts, so "transcript" and "transcription" meet. */
const words = (text: string) =>
  new Set(
    text
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((w) => w.length > 1 && !STOP.has(w))
      .map((w) => w.slice(0, 6)),
  );
function overlap(a: string, b: string) {
  const other = words(b);
  return [...words(a)].filter((w) => other.has(w)).length;
}

const candidateText = (c: Candidate) =>
  [c.title, c.why_it_matters, c.start_url, ...c.outline].join(" ");

/**
 * Adds focused runs the scout did not propose: first one for each must-show item nothing covers
 * yet, then the strongest remaining live pages. Each lands on its own page and is only a
 * hypothesis until a focused run and a fresh rehearsal prove it.
 */
export function fillFromSurvey(o: {
  candidates: Candidate[];
  pages: SurveyPage[];
  mustShow: string[];
  max: number;
}): Candidate[] {
  const out = [...o.candidates];
  const areas = new Set(out.map((c) => coverageArea(c.start_url)));
  const free = () =>
    o.pages.filter(
      (p) => p.status === "ok" && p.live >= 2 && !areas.has(coverageArea(p.url)),
    );
  const add = (page: SurveyPage, why: string) => {
    areas.add(coverageArea(page.url));
    out.push(
      Candidate.parse({
        title: `Try ${page.label}`,
        why_it_matters: why,
        start_url: page.url,
        outline: [
          "Find the live control on this page.",
          "Operate it once with its default settings or an inline sample; leave optional settings alone.",
          "Wait for the visible result. Report a blocker if nothing useful can be done without an account.",
        ],
        needs_sign_in: false,
        performed: false,
        steps: [],
      }),
    );
  };
  for (const item of o.mustShow) {
    if (out.length >= o.max) break;
    if (out.some((c) => overlap(item, candidateText(c)) >= 2)) continue;
    const best = free()
      .map((p) => ({
        p,
        // A page's name says what it is; its description only mentions things.
        score: overlap(item, `${p.label} ${p.url}`) * 3 + overlap(item, p.summary),
      }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || b.p.live - a.p.live)[0];
    if (best) add(best.p, item);
  }
  const wanted = Math.min(o.max, FILM_FLOWS);
  for (const page of free().sort((a, b) => b.live - a.live)) {
    if (out.length >= wanted) break;
    add(page, page.summary || `Shows ${page.label}.`);
  }
  return out;
}

/** A replayed flow that does more than dismiss a banner: worth counting toward the film. */
export function substantialFlow(flow: Flow): boolean {
  return (
    flow.rehearsal?.ok === true &&
    flow.steps.length >= 3 &&
    flow.steps.some(
      (s) =>
        ["type", "select", "press"].includes(s.action) ||
        (s.action === "click" &&
          !/\b(accept|allow|agree|cookies?|consent)\b/i.test(
            s.target?.text ?? "",
          )),
    )
  );
}
