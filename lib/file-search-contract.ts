import { z } from "zod";

export const MAX_QUERY_LENGTH = 500;
export const DEFAULT_MAX_FILE_BYTES = 512 * 1024;
export const MAX_FILE_BYTES_CAP = 1024 * 1024;
export const DEFAULT_MAX_MATCHES = 200;
export const MAX_MATCHES_CAP = 500;
export const MAX_MATCHES_PER_FILE = 20;
export const DEFAULT_TIMEOUT_MS = 15_000;
export const MAX_TIMEOUT_MS = 30_000;
export const MAX_LINE_PREVIEW_CHARS = 300;

export const DEFAULT_SEARCH_EXCLUDES = [
  ".git",
  "node_modules",
  "vendor",
  "dist",
  "build",
] as const;

export const fileSearchOptionsSchema = z.object({
  query: z
    .string()
    .min(1)
    .max(MAX_QUERY_LENGTH)
    .refine((value) => !value.includes("\0"), "Query must not contain NUL bytes."),
  path: z.string().max(1024).default(""),
  caseSensitive: z.boolean().default(false),
  regex: z.boolean().default(false),
  includeIgnored: z.boolean().default(false),
  maxMatches: z.number().int().min(1).max(MAX_MATCHES_CAP).optional(),
  maxFileBytes: z.number().int().min(1024).max(MAX_FILE_BYTES_CAP).optional(),
  timeoutMs: z.number().int().min(500).max(MAX_TIMEOUT_MS).optional(),
});

export const fileSearchMatchSchema = z.object({
  path: z.string(),
  line: z.number().int().min(1),
  column: z.number().int().min(1),
  endColumn: z.number().int().min(1).optional(),
  matchStart: z.number().int().min(0),
  matchEnd: z.number().int().min(0),
  preview: z.string(),
});

export const fileSearchResultSchema = z.object({
  matches: z.array(fileSearchMatchSchema),
  truncated: z.boolean(),
  truncatedReason: z.enum(["max_matches", "timeout", "max_files", "output_limit"]).optional(),
  scannedFiles: z.number().int().min(0).optional(),
  engine: z.enum(["rg", "git-grep", "node", "grep", "unavailable"]),
  warning: z.string().optional(),
});

export type FileSearchOptions = z.infer<typeof fileSearchOptionsSchema>;
export type FileSearchInput = z.input<typeof fileSearchOptionsSchema>;
export type FileSearchMatch = z.infer<typeof fileSearchMatchSchema>;
export type FileSearchResult = z.infer<typeof fileSearchResultSchema>;
