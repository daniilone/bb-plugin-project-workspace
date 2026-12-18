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

export type FileRowTint = "excluded" | "unmapped" | "local" | "server";

const rowTintClasses: Record<FileRowTint, string> = {
  excluded: "bg-violet-500/10",
  unmapped: "bg-orange-500/5",
  local: "bg-emerald-500/7",
  server: "bg-sky-500/8",
};

const rowTintColors: Record<FileRowTint, string> = {
  excluded: "color-mix(in oklab, var(--color-violet-500) 10%, transparent)",
  unmapped: "color-mix(in oklab, var(--color-orange-500) 5%, transparent)",
  local: "color-mix(in oklab, var(--color-emerald-500) 7%, transparent)",
  server: "color-mix(in oklab, var(--color-sky-500) 8%, transparent)",
};

const rowHoverColor = "color-mix(in oklab, var(--accent) 40%, transparent)";
const rowSelectedColor = "color-mix(in oklab, var(--color-blue-500) 15%, transparent)";
const rowSelectedHoverColor = "color-mix(in oklab, var(--color-blue-500) 20%, transparent)";

function rowStripes(stateColor: string, tintColor: string): string {
  return `repeating-linear-gradient(135deg, ${stateColor} 0 5px, ${tintColor} 5px 10px)`;
}

export const fileRowStripes =
  "hover:bg-transparent hover:[background-image:var(--file-row-hover-stripes)] data-[selected=true]:bg-transparent data-[selected=true]:[background-image:var(--file-row-stripes)] data-[selected=true]:hover:bg-transparent data-[selected=true]:hover:[background-image:var(--file-row-selected-hover-stripes)]";

export function fileRowSurface(tint: FileRowTint | undefined): string {
  if (!tint) {
    return "hover:bg-accent/40 data-[selected=true]:bg-blue-500/15 data-[selected=true]:hover:bg-blue-500/20";
  }
  return cn(rowTintClasses[tint], fileRowStripes);
}

export function fileRowTint(tint: FileRowTint | undefined): CSSProperties {
  if (!tint) return {};
  const tintColor = rowTintColors[tint];
  return {
    "--file-row-hover-stripes": rowStripes(rowHoverColor, tintColor),
    "--file-row-stripes": rowStripes(rowSelectedColor, tintColor),
    "--file-row-selected-hover-stripes": rowStripes(rowSelectedHoverColor, tintColor),
  } as CSSProperties;
}
