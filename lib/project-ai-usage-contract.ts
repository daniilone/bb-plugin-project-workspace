import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const date = z.iso.date();
const dimension = z.object({ id: z.string(), name: z.string() });
const usage = z.object({
  tokens: z.number(),
  input: z.number(),
  output: z.number(),
  cacheRead: z.number(),
  cacheWrite: z.number(),
  estimatedUsd: z.number(),
  pricedTokens: z.number(),
});

export const projectAiUsageRpc = defineRpcContract({
  project_ai_usage: {
    input: z.object({
      projectId: z.string().regex(/^proj_[a-zA-Z0-9_-]{1,100}$/),
      from: date.nullable(),
      through: date.nullable(),
    }).refine(({ from, through }) => from === null || through === null || from <= through,
      { message: "Invalid date range" }),
    output: z.object({
      groups: z.array(dimension),
      teams: z.array(dimension.extend({ members: z.array(dimension) })),
      coordinators: z.array(dimension),
      rows: z.array(usage.extend({
        date,
        provider: z.string(),
        model: z.string().nullable(),
        group: z.string().nullable(),
        team: z.string().nullable(),
        member: z.string().nullable(),
        coordinator: z.string().nullable(),
      })),
      threadsWithoutUsage: z.number(),
    }),
  },
});

export type ProjectAiUsage = z.infer<typeof projectAiUsageRpc.project_ai_usage.output>;
export type AiUsageRow = ProjectAiUsage["rows"][number];
export type AiUsage = z.infer<typeof usage>;

export function emptyAiUsage(): AiUsage {
  return { tokens: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, estimatedUsd: 0, pricedTokens: 0 };
}

export function addAiUsage(target: AiUsage, value: AiUsage) {
  target.tokens += value.tokens;
  target.input += value.input;
  target.output += value.output;
  target.cacheRead += value.cacheRead;
  target.cacheWrite += value.cacheWrite;
  target.estimatedUsd += value.estimatedUsd;
  target.pricedTokens += value.pricedTokens;
}
