import type { z } from "zod";
import type { Brand, Flow, ReplayPlan, SurveyPage } from "@agentcast/shared";
import type { PageRead } from "@agentcast/browser";
import type { PageColors, LogoCandidate, ColorSample } from "./brand";
import type { PageFacts } from "./tour";
import type { SessionState } from "./artifacts";
import type { Llm, OnEvent } from "@agentcast/llm";

export type BrowserOptions = {
  /** A bounded local locator repair; credentials never enter the model's context. */
  healing?: { llm: Pick<Llm, "json">; onEvent?: OnEvent };
  /** Overall local operation deadline, including page evaluation and cleanup. Default 60 s. */
  timeoutMs?: number;
  /** Discovery needs page facts, not another hero/logo capture. */
  captureAssets?: boolean;
  signal?: AbortSignal;
  storageState?: SessionState;
  authorizedUrl: string;
  dir: string;
};
export type RehearsalResult = { flow: Flow; replay?: ReplayPlan };
/** Neeraj's recorder boundary. The explorer never accepts an agent's self-reported replay success. */
export type BrowserAdapter = {
  readPage(url: string, options: BrowserOptions): Promise<PageRead>;
  inspect(
    url: string,
    options: BrowserOptions,
  ): Promise<{
    facts: PageFacts;
    colors?: PageColors;
    samples?: ColorSample[];
    logo?: Brand["logo"];
    logos?: LogoCandidate[];
    fonts?: { display: string; text: string };
    radius?: number;
    hero?: string;
    gradient?: string[];
    /** Viewport captures of the site's pages (brief/captures/NN.jpg). */
    captures?: { file: string; url: string }[];
    /** Other companies' logos the page shows in a row (brief/logos/NN.png). */
    cloud?: { file: string; kind: "integrations" | "customers" | "unknown" }[];
  }>;
  rehearse(flow: Flow, options: BrowserOptions): Promise<RehearsalResult>;
  /** Links that only appear while a header menu is open. */
  menuLinks?(url: string, options: BrowserOptions): Promise<PageFacts["links"]>;
  /** Opens each page and counts its live controls; no model involved. */
  surveyPages?(urls: string[], options: BrowserOptions): Promise<SurveyPage[]>;
  signIn?(options: {
    url: string;
    profileDir: string;
    signal?: AbortSignal;
    done?: Promise<void>;
    onOpen?: () => void;
  }): Promise<SessionState>;
};
export type ArtifactIO = {
  read<S extends z.ZodType>(rel: string, schema: S): Promise<z.output<S>>;
  write<S extends z.ZodType>(
    rel: string,
    schema: S,
    value: z.input<S>,
  ): Promise<z.output<S>>;
};

/** An explicit compatibility seam; replacing this adapter does not change provider or story logic. */
export async function recorderAdapter(): Promise<BrowserAdapter> {
  const module = (await import("@agentcast/recorder")) as {
    exploreBrowser?: BrowserAdapter;
  };
  return (
    module.exploreBrowser ?? (await import("./local")).localBrowserAdapter()
  );
}

/** Stub mode is explicit; provider errors never silently turn into fixture successes. */
export function fixtureStages(): boolean {
  return (
    process.env.AGENTCAST_STAGE_MODE === "stub" ||
    (process.env.AGENTCAST_STAGE_MODE !== "real" &&
      process.env.AGENTCAST_STUB_DELAY_MS !== undefined)
  );
}
