import { z } from "zod";

/** Numeric counters only; never prompts, credentials or tool bodies. */
export const LlmUsage = z.object({
  schemaVersion: z.literal(1),
  input: z.number().nonnegative(),
  cached: z.number().nonnegative(),
  output: z.number().nonnegative(),
  limit: z.number().positive(),
  calls: z.array(
    z.object({
      stage: z.string(),
      kind: z.enum(["json", "agent"]),
      input: z.number().nonnegative(),
      cached: z.number().nonnegative(),
      output: z.number().nonnegative(),
      elapsedMs: z.number().nonnegative(),
      status: z.enum(["done", "failed"]),
    }),
  ),
});
export type LlmUsage = z.infer<typeof LlmUsage>;
export const ProductionReview = z.object({
  schemaVersion: z.literal(1),
  selected: z.array(z.string()),
  recorded: z.array(z.string()),
  missing: z.array(z.string()),
  seconds: z.number().nonnegative(),
  limited: z.boolean(),
  message: z.string(),
});
export const PreviewQuality = z.object({
  schemaVersion: z.literal(1),
  passed: z.boolean(),
  stillShare: z.number().min(0).max(1),
  reasons: z.array(z.string()),
});
