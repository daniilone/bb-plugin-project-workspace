// Shared empty/error state used by the mount list, browser, editor, and
// terminal so every "nothing here" surface has the same shape: a quiet icon,
// one clear title, an optional explanation, and an optional action.
import type { ReactNode } from "react";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

export function EmptyState({
  icon = "FolderOpen",
  title,
  description,
  action,
  className,
}: {
  icon?: string;
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex min-h-48 items-center justify-center p-6", className)}>
      <div className="flex w-full max-w-sm flex-col items-center gap-3 rounded-lg border border-dashed border-border/80 bg-muted/20 px-6 py-8 text-center">
        <span className="flex size-10 items-center justify-center rounded-full bg-muted text-muted-foreground">
          <Icon name={icon} className="size-5" />
        </span>
        <div className="space-y-1">
          <p className="text-sm font-medium text-foreground">{title}</p>
          {description === undefined ? null : (
            <p className="text-xs leading-relaxed text-muted-foreground">{description}</p>
          )}
        </div>
        {action === undefined ? null : <div className="pt-1">{action}</div>}
      </div>
    </div>
  );
}

export function LoadingState({
  label,
  className,
}: {
  label: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex items-center justify-center gap-2 px-3 py-8 text-sm text-muted-foreground",
        className,
      )}
      role="status"
      aria-live="polite"
    >
      <Icon name="Spinner" className="size-4 animate-spin" />
      <span>{label}</span>
    </div>
  );
}
