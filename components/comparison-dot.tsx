import { cn } from "@/lib/utils";
import { comparisonColors, comparisonLabels, type ComparisonProgress, type ComparisonStatus } from "./compare-files";

export function ComparisonProgressBar({ title, progress, tone }: {
  title: string;
  progress: ComparisonProgress;
  tone: "background" | "manual";
}) {
  const percent = progress.total > 0 ? Math.min(100, Math.round((progress.completed / progress.total) * 100)) : 0;
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2 text-[11px] leading-none text-muted-foreground">
        <span className="truncate">
          <span className="font-medium text-foreground">{title}</span>
          {" · "}
          {progress.label}
        </span>
        <span className="shrink-0 tabular-nums">
          {progress.completed}/{progress.total} ({percent}%)
        </span>
      </div>
      <div
        role="progressbar"
        aria-label={`${title} progress`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
      >
        <div
          className={cn(
            "h-full rounded-full transition-[width] duration-200",
            tone === "background" ? "bg-amber-500" : "bg-primary",
            percent === 0 && "animate-pulse",
          )}
          style={{ width: percent > 0 ? `${percent}%` : "12%" }}
        />
      </div>
    </div>
  );
}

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
