import * as v from "valibot";
import { request } from "./client";

const ExploreAppDetailItemSchema = v.strictObject({
  name: v.string(),
  description: v.string(),
});

export const ExploreAppDetailSchema = v.strictObject({
  toolkit: v.string(),
  actions: v.array(ExploreAppDetailItemSchema),
  triggers: v.array(ExploreAppDetailItemSchema),
});

export type ExploreAppDetailItem = v.InferOutput<typeof ExploreAppDetailItemSchema>;
export type ExploreAppDetail = v.InferOutput<typeof ExploreAppDetailSchema>;

export function fetchExploreAppDetail(toolkit: string): Promise<ExploreAppDetail> {
  return request<ExploreAppDetail>(`/apps/catalog/${encodeURIComponent(toolkit)}/detail`, {
    retry: false,
    schema: ExploreAppDetailSchema,
  });
}
