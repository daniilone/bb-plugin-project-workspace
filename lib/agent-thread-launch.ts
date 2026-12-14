import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const id = z.string().regex(/^[a-zA-Z0-9_-]+$/).max(128);

// Allow just the composer fields and section placement. BB validates the
// full provider options, prompt parts and environment when it spawns.
const composerRequest = z.object({
  projectId: id,
  providerId: z.string(),
  model: z.string(),
  reasoningLevel: z.string(),
  serviceTier: z.string().optional(),
  permissionMode: z.string(),
  sessionOptions: z.record(z.string(), z.json()).optional(),
  executionInputSources: z.record(z.string(), z.json()),
  environment: z.record(z.string(), z.json()),
  input: z.array(z.json()),
  sendAt: z.number().optional(),
  pluginSubmission: z.object({ pluginId: id, data: z.json() }).optional(),
  sectionId: id.optional(),
});

export const agentThreadLaunchRpc = defineRpcContract({
  agent_thread_spawn: {
    input: z.object({
      request: composerRequest,
      profile: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("team"), id: z.uuid() }),
        z.object({ kind: z.literal("orchestrator"), id: z.uuid() }),
      ]),
    }),
    output: z.object({ id }),
  },
});
