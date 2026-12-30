/**
 * The per-call `model` input of the `review` tools.
 */
import { z } from "zod";

/** A plain model name: it cannot start with `-`, so it is never read as a flag. */
export const reviewModel = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/, "model must be a plain model name")
  .optional()
  .describe("Model for this call. Overrides the bridge's configured review model.");

/** Run `fn`; if it fails with a caller-chosen model, name that model in the error. */
export async function namingModel<T>(
  model: string | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (model === undefined) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`review with model "${model}" failed: ${detail}`, { cause: err });
  }
}
