import { cn } from "@/lib/utils";
import { comparisonColors, comparisonLabels, type ComparisonStatus } from "./compare-files";

export function ComparisonDot({ name, status, onCheck }: {
  name: string;
  status?: ComparisonStatus;
  onCheck?: () => void;
}) {
  if (status === undefined || status === "excluded") return null;
  const label = comparisonLabels[status];
  const dot = <span role="img" aria-label={label} title={onCheck === undefined ? label : undefined} className={cn("size-2 shrink-0 rounded-full", comparisonColors[status], status === "pending" && "animate-pulse")} />;
  if (onCheck === undefined) return dot;
  return (
    <button
      type="button"
      aria-label={`Check status for ${name}`}
      title={`${label} · Check status`}
      disabled={status === "pending"}
      className="flex size-6 shrink-0 items-center justify-center rounded hover:bg-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      onClick={onCheck}
    >
      {dot}
    </button>
  );
}
