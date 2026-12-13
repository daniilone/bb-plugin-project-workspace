import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  PROJECT_SECTIONS_CHANGED,
  PROJECT_SECTIONS_ROUTE,
  projectSectionsSchema,
  sectionActionSchema,
} from "./project-sections";

export async function readProjectSections(bb: BbPluginApi, projectId: string) {
  return projectSectionsSchema.parse((await bb.storage.kv.get(`project-sections:${projectId}`)) ?? {});
}

export function registerProjectSections(bb: BbPluginApi) {
  const pendingWrites = new Map<string, Promise<Response>>();

  for (const method of ["GET", "POST"] as const) {
    bb.http.route(method, PROJECT_SECTIONS_ROUTE, async ({ req }) => {
      const projectId = new URL(req.url).searchParams.get("project");
      if (projectId === null || !/^proj_[a-zA-Z0-9_-]{1,100}$/.test(projectId)) {
        return Response.json({ error: "A BB project is required" }, { status: 400 });
      }
      try {
        await bb.sdk.projects.get({ projectId });
      } catch {
        return Response.json({ error: "Project not available" }, { status: 404 });
      }
      const key = `project-sections:${projectId}`;
      const read = () => readProjectSections(bb, projectId);
      if (method === "GET") return Response.json(await read());

      const parsed = sectionActionSchema.safeParse(await req.json().catch(() => null));
      if (!parsed.success) return Response.json({ error: "Invalid section change" }, { status: 400 });
      const action = parsed.data;

      const write = async () => {
        const state = await read();
        if (action.action === "create") {
          state.sections.push({ id: `pws_${randomUUID()}`, name: action.name });
        } else {
          const section = state.sections.find(({ id }) => id === action.id);
          const isLegacy = action.id !== null && !action.id.startsWith("pws_");
          if (action.id !== null && section === undefined) {
            const exists = isLegacy && state.legacyNames[action.id] !== null &&
              (await bb.sdk.threadSections.list()).some(({ id }) => id === action.id);
            if (!exists) return Response.json({ error: "Section not available" }, { status: 404 });
          }
          if (action.action === "assign") {
            const thread = await bb.sdk.threads.get({ threadId: action.threadId }).catch(() => null);
            if (thread?.projectId !== projectId) {
              return Response.json({ error: "Thread not available in this project" }, { status: 404 });
            }
            if (action.id === thread.sectionId) delete state.assignments[action.threadId];
            else state.assignments[action.threadId] = action.id;
          } else if (action.action === "rename") {
            if (section !== undefined) section.name = action.name;
            else state.legacyNames[action.id] = action.name;
          } else {
            if (section !== undefined) state.sections = state.sections.filter(({ id }) => id !== action.id);
            else state.legacyNames[action.id] = null;
            for (const [threadId, id] of Object.entries(state.assignments)) {
              if (id === action.id) state.assignments[threadId] = null;
            }
          }
        }
        await bb.storage.kv.set(key, state);
        bb.realtime.publish(PROJECT_SECTIONS_CHANGED, { projectId });
        return Response.json(state);
      };

      // Serialize read-modify-write operations for this project across windows.
      const pending = (pendingWrites.get(key) ?? Promise.resolve()).then(write, write);
      pendingWrites.set(key, pending);
      try {
        return await pending;
      } finally {
        if (pendingWrites.get(key) === pending) pendingWrites.delete(key);
      }
    });
  }
}
