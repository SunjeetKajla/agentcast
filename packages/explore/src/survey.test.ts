import { describe, expect, it } from "vitest";
import type { Flow, SurveyPage } from "@agentcast/shared";
import { Candidate } from "./agent";
import {
  isContactPage,
  navigationInventory,
  routeRank,
} from "./coverage";
import { fillFromSurvey, liveScore, substantialFlow, surveyTargets } from "./survey";

const root = "https://acme.test/";
const link = (path: string, text = path, inNav = false) => ({
  text,
  href: `https://acme.test${path}`,
  inNav,
});
const facts = (links: ReturnType<typeof link>[]) => ({
  url: root,
  title: "Acme",
  height: 1000,
  viewport: 800,
  links,
  tabs: [],
});
const page = (path: string, live: number, summary = ""): SurveyPage => ({
  url: `https://acme.test${path}`,
  label: path.split("/").pop()!.replace(/-/g, " "),
  summary,
  text: "",
  status: "ok",
  live,
  signals: [],
});
const none = { input: 0, file: 0, play: 0, choice: 0, tab: 0, action: 0, demo: 0 };

describe("product map", () => {
  it("keeps product pages when low-value pages come first on the page", () => {
    const blogs = Array.from({ length: 6 }, (_, i) => link(`/section-${i}/about`));
    const report = navigationInventory(
      root,
      facts([
        link("/blogs/launch"),
        link("/stories/a"),
        link("/trust-center"),
        link("/contact-us"),
        ...blogs,
        link("/products/token-factory"),
        link("/apis/translation"),
      ]),
      { maxSections: 4 } as never,
    );
    const ids = report.areas.map((a) => a.id);
    expect(ids).toContain("acme.test/token-factory");
    expect(ids).toContain("acme.test/translation");
    expect(ids).not.toContain("acme.test/blogs");
  });

  it("treats each API as its own service", () => {
    const report = navigationInventory(
      root,
      facts([link("/apis/speech-to-text"), link("/apis/translation")]),
    );
    expect(report.areas.map((a) => a.id)).toEqual(
      expect.arrayContaining(["acme.test/speech-to-text", "acme.test/translation"]),
    );
  });

  it("ranks menu entries as products and never surveys blogs", () => {
    expect(routeRank("https://acme.test/coding-agents", true)).toBe(0);
    expect(routeRank("https://acme.test/blogs/x", true)).toBe(2);
    const report = navigationInventory(
      root,
      facts([link("/blogs/x"), link("/products/edge")]),
    );
    expect(surveyTargets(report)).toEqual(["https://acme.test/products/edge"]);
  });

  it("recognises a contact page by address, not by the word", () => {
    expect(isContactPage("https://acme.test/contact-us")).toBe(true);
    expect(isContactPage("https://acme.test/app/import-contacts")).toBe(false);
  });
});

describe("live controls", () => {
  it("scores what can be operated", () => {
    expect(liveScore(none)).toEqual({ live: 0, signals: [] });
    expect(liveScore({ ...none, input: 1, action: 1 })).toEqual({
      live: 5,
      signals: ["input", "action"],
    });
    // A single tab is decoration; a tab set is a control.
    expect(liveScore({ ...none, tab: 1 }).live).toBe(0);
    expect(liveScore({ ...none, tab: 3 }).live).toBe(1);
  });
});

describe("filling candidates from the survey", () => {
  const scouted = Candidate.parse({
    title: "Generate speech",
    start_url: "https://acme.test/products/speech",
  });

  it("covers an uncovered must-show item on its own page", () => {
    const out = fillFromSurvey({
      candidates: [scouted],
      pages: [
        page("/products/speech", 8),
        page("/products/document-ai", 3, "Turn a PDF into a structured table"),
        page("/products/edge", 0, "PDF on device"),
      ],
      mustShow: ["A PDF becoming a structured table"],
      max: 2,
    });
    expect(out.map((c) => c.start_url)).toEqual([
      "https://acme.test/products/speech",
      "https://acme.test/products/document-ai",
    ]);
    expect(out[1]!.why_it_matters).toBe("A PDF becoming a structured table");
  });

  it("fills to a film's worth with the strongest pages and no more", () => {
    const out = fillFromSurvey({
      candidates: [],
      pages: [1, 2, 3, 4, 5, 6].map((n) => page(`/products/p${n}`, n + 1)),
      mustShow: [],
      max: 5,
    });
    expect(out).toHaveLength(4);
    expect(out[0]!.start_url).toBe("https://acme.test/products/p6");
  });

  it("skips gated pages and pages with nothing to operate", () => {
    const out = fillFromSurvey({
      candidates: [],
      pages: [{ ...page("/products/a", 9), status: "gated" }, page("/products/b", 1)],
      mustShow: [],
      max: 5,
    });
    expect(out).toEqual([]);
  });
});

it("does not count dismissing a cookie banner as a substantial flow", () => {
  const flow = (text: string) =>
    ({
      rehearsal: { ok: true, seconds: 3 },
      steps: [
        { id: "s1", action: "scroll" },
        { id: "s2", action: "scroll" },
        { id: "s3", action: "click", target: { text } },
      ],
    }) as unknown as Flow;
  expect(substantialFlow(flow("Accept all"))).toBe(false);
  expect(substantialFlow(flow("Generate"))).toBe(true);
});
