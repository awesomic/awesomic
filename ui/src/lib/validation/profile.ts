import * as v from "valibot";

export const profileSchema = v.object({
  name: v.pipe(
    v.string(),
    v.trim(),
    v.nonEmpty("Name is required"),
    v.maxLength(100, "Name must be 100 characters or fewer"),
  ),
  /** The job title teammates see when they assign work; empty clears it. */
  jobTitle: v.pipe(v.string(), v.trim(), v.maxLength(80, "Title must be 80 characters or fewer")),
});
export type ProfileValues = v.InferOutput<typeof profileSchema>;
