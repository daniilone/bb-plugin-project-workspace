import { cn } from "@/lib/utils";
import { comparisonColors, comparisonLabels, type ComparisonStatus } from "./compare-files";

export function ComparisonDot({ name, status, onCheck, checkSelection }: {
  name: string;
  status?: ComparisonStatus;
  onCheck?: () => void;
  checkSelection?: boolean;
}) {
  if (status === undefined || status === "excluded") return null;
  const label = comparisonLabels[status];
  const dot = <span role="img" aria-label={label} title={onCheck === undefined ? label : undefined} className={cn("size-2 shrink-0 rounded-full", comparisonColors[status], status === "pending" && "animate-pulse")} />;
  if (onCheck === undefined) return dot;
  return (
    <button
      type="button"
      aria-label={checkSelection ? "Refresh selected statuses" : `Check status for ${name}`}
      title={`${label} · ${checkSelection ? "Refresh selected statuses" : "Check status"}`}
      disabled={status === "pending"}
      className="flex size-5 shrink-0 items-center justify-center rounded hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring pointer-coarse:size-9"
      onClick={onCheck}
    >
      {dot}
    </button>
  );
}
