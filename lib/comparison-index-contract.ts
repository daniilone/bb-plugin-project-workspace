import { z } from "zod";

export const indexEntrySchema = z.object({
  path: z.string(),
  kind: z.enum(["file", "dir"]),
  size: z.number(),
  mtimeMs: z.number().nullable(),
  ctimeMs: z.number().nullable().optional(),
  indexedAt: z.number().optional(),
});
export const treeSnapshotSchema = z.object({
  root: z.string(), generation: z.number(), entries: z.array(indexEntrySchema), complete: z.boolean(),
  truncated: z.boolean().optional(), error: z.string().optional(), scannedAt: z.number(),
});
export const localWatchSignalSchema = z.object({
  watchId: z.string(), hostId: z.string().optional(), root: z.string(),
  kind: z.enum(["changed", "rescan-required", "watch-error"]),
  paths: z.array(z.string()).optional(), error: z.string().optional(),
});
export type IndexEntry = z.infer<typeof indexEntrySchema>;
export type TreeSnapshot = z.infer<typeof treeSnapshotSchema>;
export type LocalWatchSignal = z.infer<typeof localWatchSignalSchema>;
