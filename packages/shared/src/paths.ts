import type { z } from "zod";
import type { FormFactor, Lang } from "./common.ts";
import { Brand, CreativeBrief, ProductBrief } from "./brief.ts";
import { ChangeReport } from "./changes.ts";
import { Edl } from "./edl.ts";
import { FlowsFile, ReplayPlan } from "./flow.ts";
import {
  ExplorationTask,
  ExplorationPlan,
  RehearsalFile,
  AuthState,
  BrowserTrace,
  BrowserRuntime,
} from "./exploration.ts";
import { Job } from "./job.ts";
import { MusicPlan } from "./music.ts";
import { BeatSheet } from "./reference.ts";
import { ArtDirection, BrandKit, LayerList, ProductOutputs, FlowAudioFiles } from "./art.ts";
import { CoverageReport } from "./coverage.ts";
import { FilmPlan, SiteSurvey } from "./survey.ts";
import { RecordingDiagnostics } from "./recording-diagnostics.ts";
import { Script, Storyboard } from "./story.ts";
import { Timeline } from "./timeline.ts";
import { Voiceover } from "./voice.ts";
import { LlmUsage, ProductionReview, PreviewQuality } from "./production.ts";
import { FilmIntent, EvidenceFile, QualityReport, RecoveryJournal, CaptureReport, CaptureOverrides, QualityRevision, CapturePlan, StoredOutputIndex } from "./evidence.ts";

// Where everything lives inside a job dir ($AGENTCAST_HOME/jobs/<id>/). Use these, don't hand-write paths.

export const jobPaths = {
  llmUsage: "llm/usage.json",
  productionReview: "record/review.json",
  previewQuality: "out/quality.json",
  state: "state.json",
  events: "events.ndjson",
  productBrief: "brief/product-brief.json",
  creativeBrief: "brief/creative.json",
  brand: "brief/brand.json",
  brandKit: "brief/brand-kit.json",
  artDirection: "brief/art-direction.json",
  hero: "brief/hero.jpg",
  flows: "explore/flows.json",
  explorationTrace: (taskId: string) => `explore/traces/${taskId}.json`,
  browserRuntime: (taskId: string) => `explore/runtime/${taskId}.json`,
  coverage: "explore/coverage.json",
  filmIntent: "brief/film-plan.json",
  evidence: "record/evidence.json",
  quality: "quality/report.json",
  recovery: "recovery/attempts.json",
  captureReport: "record/capture-report.json",
  captureOverrides: "record/overrides.json",
  capturePlan: "record/plan.json",
  qualityRevision: "quality/revision.json",
  siteSurvey: "explore/survey.json",
  filmPlan: "explore/film-plan.json",
  recording: (ff: FormFactor) => `record/${ff}/recording.mp4`,
  timeline: (ff: FormFactor) => `record/${ff}/timeline.json`,
  recordingDiagnostics: (ff: FormFactor) => `record/${ff}/diagnostics.json`,
  replayPlan: "record/replay-plan.json",
  outputs: "record/outputs.json",
  changes: "record/changes.json",
  storyboard: "script/storyboard.json",
  script: (lang: Lang) => `script/script.${lang}.json`,
  beatSheet: "script/beat-sheet.json",
  voice: (lang: Lang) => `voice/${lang}.json`,
  voiceClip: (lang: Lang, beatId: string) => `voice/${lang}/${beatId}.mp3`,
  edl: "render/edl.json",
  musicPlan: "render/music-plan.json",
  layers: "render/layers.json",
  preview: "out/preview.mp4",
  output: (variantId: string, ext: "mp4" | "srt" | "vtt") =>
    `out/${variantId}.${ext}`,
} as const;

/** Every schema-validated artifact, by job-relative path. */
export const ARTIFACTS: { pattern: RegExp; schema: z.ZodType }[] = [
  { pattern: /^llm\/usage\.json$/, schema: LlmUsage },
  { pattern: /^record\/review\.json$/, schema: ProductionReview },
  { pattern: /^out\/quality\.json$/, schema: PreviewQuality },
  { pattern: /^brief\/film-plan\.json$/, schema: FilmIntent },
  { pattern: /^record\/evidence\.json$/, schema: EvidenceFile },
  { pattern: /^quality\/report\.json$/, schema: QualityReport },
  { pattern: /^recovery\/attempts\.json$/, schema: RecoveryJournal },
  { pattern: /^record\/capture-report\.json$/, schema: CaptureReport },
  { pattern: /^record\/overrides\.json$/, schema: CaptureOverrides },
  { pattern: /^record\/plan\.json$/, schema: CapturePlan },
  { pattern: /^quality\/revision\.json$/, schema: QualityRevision },
  { pattern: /^state\.json$/, schema: Job },
  { pattern: /^brief\/product-brief\.json$/, schema: ProductBrief },
  { pattern: /^brief\/creative\.json$/, schema: CreativeBrief },
  { pattern: /^brief\/brand\.json$/, schema: Brand },
  { pattern: /^brief\/brand-kit\.json$/, schema: BrandKit },
  { pattern: /^brief\/art-direction\.json$/, schema: ArtDirection },
  { pattern: /^explore\/flows\.json$/, schema: FlowsFile },
  { pattern: /^explore\/tasks\/[a-z0-9_-]+\.json$/i, schema: ExplorationTask },
  { pattern: /^explore\/plan\.json$/, schema: ExplorationPlan },
  {
    pattern: /^explore\/rehearsals\/[a-z0-9_.-]+\.json$/i,
    schema: RehearsalFile,
  },
  { pattern: /^explore\/traces\/[a-z0-9_-]+\.json$/i, schema: BrowserTrace },
  { pattern: /^explore\/runtime\/[a-z0-9_-]+\.json$/i, schema: BrowserRuntime },
  { pattern: /^explore\/coverage\.json$/, schema: CoverageReport },
  { pattern: /^explore\/survey\.json$/, schema: SiteSurvey },
  { pattern: /^explore\/film-plan\.json$/, schema: FilmPlan },
  { pattern: /^auth\/state\.json$/, schema: AuthState },
  { pattern: /^record\/(desktop|mobile)\/timeline\.json$/, schema: Timeline },
  { pattern: /^record\/(desktop|mobile)\/diagnostics\.json$/, schema: RecordingDiagnostics },
  { pattern: /^record\/replay-plan\.json$/, schema: ReplayPlan },
  { pattern: /^record\/outputs\.json$/, schema: ProductOutputs },
  { pattern: /^record\/output\/[a-zA-Z0-9_.-]+\.json$/, schema: StoredOutputIndex },
  { pattern: /^record\/changes\.json$/, schema: ChangeReport },
  { pattern: /^script\/storyboard\.json$/, schema: Storyboard },
  { pattern: /^script\/script\.[a-z-]+\.json$/, schema: Script },
  { pattern: /^script\/beat-sheet\.json$/, schema: BeatSheet },
  { pattern: /^voice\/[a-z-]+\.json$/, schema: Voiceover },
  { pattern: /^render\/edl\.json$/, schema: Edl },
  { pattern: /^render\/music-plan\.json$/, schema: MusicPlan },
  { pattern: /^render\/layers\.json$/, schema: LayerList },
];

export function schemaForPath(relPath: string): z.ZodType | undefined {
  return ARTIFACTS.find((a) => a.pattern.test(relPath))?.schema;
}
