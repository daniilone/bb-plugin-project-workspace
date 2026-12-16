import type { CSSProperties, ReactNode } from "react";
import { cn } from "@/lib/utils";

export const fileTreeColumns = "[--file-tree-slot:calc(var(--spacing)*5)] pointer-coarse:[--file-tree-slot:calc(var(--spacing)*9)]";
export const fileTreeSlot = "w-(--file-tree-slot) shrink-0";
export const fileTreeName = "flex min-w-0 items-center gap-1 border-0 p-0";

export function fileTreeRowStyle(depth: number): CSSProperties {
  const indent = `calc(var(--spacing) + ${depth} * (var(--file-tree-slot) + var(--spacing)))`;
  return {
    paddingInlineStart: indent,
    minInlineSize: `calc(${indent} + 2 * var(--file-tree-slot) + var(--file-tree-row-content, 8rem))`,
  };
}

export function FileTreeIcon({ children }: { children: ReactNode }) {
  return <span className={cn(fileTreeSlot, "flex [&>span]:w-5 [&>span]:justify-start")}>{children}</span>;
}
