import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const id = z.string().regex(/^[a-zA-Z0-9_-]+$/).max(128);
const identity = z.object({ id, name: z.string() });
const team = identity.extend({ orchestrator: identity, workers: z.array(identity) });

export const orchestratorUsageRpc = defineRpcContract({
  agent_usage_catalog: {
    input: z.object({ projectId: id }),
    output: z.object({ teams: z.array(team), coordinators: z.array(identity) }),
  },
  agent_usage_threads: {
    input: z.object({ projectId: id, threadIds: z.array(id).max(100) }),
    output: z.array(z.object({
      threadId: id,
      team: team.nullable(),
      coordinator: identity.nullable(),
      assignment: z.object({
        team: identity,
        member: identity.nullable(),
        coordinator: identity.optional(),
      }).nullable(),
    })),
  },
});
