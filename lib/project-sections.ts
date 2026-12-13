import { z } from "zod";

export const PROJECT_SECTIONS_ROUTE = "/project-sections";
export const PROJECT_SECTIONS_CHANGED = "project-sections-changed";

const sectionId = z.string().regex(/^[a-zA-Z0-9_-]{1,120}$/);
const threadId = z.string().regex(/^thr_[a-zA-Z0-9_-]{1,100}$/);
export const sectionName = z.string().trim().min(1).max(160);

export const projectSectionsSchema = z.object({
  sections: z.array(z.object({ id: sectionId, name: sectionName })).default([]),
  legacyNames: z.record(sectionId, sectionName.nullable()).default({}),
  assignments: z.record(threadId, sectionId.nullable()).default({}),
});

export const sectionActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("create"), name: sectionName }),
  z.object({ action: z.literal("rename"), id: sectionId, name: sectionName }),
  z.object({ action: z.literal("delete"), id: sectionId }),
  z.object({ action: z.literal("assign"), threadId, id: sectionId.nullable() }),
]);

export type ProjectSections = z.infer<typeof projectSectionsSchema>;
export type SectionAction = z.infer<typeof sectionActionSchema>;

export function workspaceSectionId(state: ProjectSections | null, thread: { id: string; sectionId: string | null }) {
  return state !== null && Object.hasOwn(state.assignments, thread.id)
    ? state.assignments[thread.id]
    : thread.sectionId;
}
