import { useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import type { WorkspaceExtensionScope } from "../lib/workspace-extensions";
import type { WorkspaceTabOrderKey } from "../lib/workspace-hierarchy";
import { errorMessage } from "./utils";

export type SortableWorkspaceTab = {
  key: WorkspaceTabOrderKey;
  title: string;
  icon?: string;
  badge?: string;
};

const SCOPE_LABELS: Record<WorkspaceExtensionScope, string> = {
  space: "workspace",
  environment: "environment",
  project: "project",
};

function moveItem<T>(items: readonly T[], fromIndex: number, toIndex: number): T[] {
  if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || fromIndex >= items.length || toIndex >= items.length) {
    return [...items];
  }
  const next = [...items];
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved);
  return next;
}

function sameOrder(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

export function WorkspaceTabOrderDialog({
  scopeKind,
  scopeName,
  tabs,
  defaultOrder,
  hasCustomOrder,
  onSave,
  onClose,
}: {
  scopeKind: WorkspaceExtensionScope;
  scopeName: string;
  tabs: readonly SortableWorkspaceTab[];
  defaultOrder: readonly WorkspaceTabOrderKey[];
  hasCustomOrder: boolean;
  onSave: (tabOrder: WorkspaceTabOrderKey[]) => Promise<void>;
  onClose: () => void;
}) {
  const initialKeys = useMemo(() => tabs.map((tab) => tab.key), [tabs]);
  const [order, setOrder] = useState<WorkspaceTabOrderKey[]>(() => initialKeys);
  const [draggedKey, setDraggedKey] = useState<WorkspaceTabOrderKey | null>(null);
  const [dropTarget, setDropTarget] = useState<{ key: WorkspaceTabOrderKey; position: "before" | "after" } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setOrder(initialKeys);
  }, [initialKeys]);

  const tabByKey = useMemo(() => new Map(tabs.map((tab) => [tab.key, tab])), [tabs]);
  const orderedTabs = useMemo(
    () => order.map((key) => tabByKey.get(key)).filter((tab): tab is SortableWorkspaceTab => tab !== undefined),
    [order, tabByKey],
  );
  const isDefaultOrder = sameOrder(order, defaultOrder);
  const canReset = !isDefaultOrder || hasCustomOrder;

  const moveByOffset = (index: number, delta: -1 | 1) => {
    setOrder((prev) => moveItem(prev, index, index + delta));
  };

  const applyDrop = (sourceKey: WorkspaceTabOrderKey, targetKey: WorkspaceTabOrderKey, position: "before" | "after") => {
    if (sourceKey === targetKey) return;
    setOrder((prev) => {
      const sourceIndex = prev.indexOf(sourceKey);
      const targetIndex = prev.indexOf(targetKey);
      if (sourceIndex === -1 || targetIndex === -1) return prev;
      const withoutSource = prev.filter((key) => key !== sourceKey);
      const nextTargetIndex = withoutSource.indexOf(targetKey);
      const insertAt = nextTargetIndex + (position === "after" ? 1 : 0);
      withoutSource.splice(insertAt, 0, sourceKey);
      return withoutSource;
    });
  };

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    try {
      await onSave(sameOrder(order, defaultOrder) ? [] : order);
      onClose();
    } catch (cause) {
      setError(errorMessage(cause));
      setSaving(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !saving) onClose(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Sort tabs</DialogTitle>
          <DialogDescription>
            Reorder tabs for {SCOPE_LABELS[scopeKind]} “{scopeName}”.
          </DialogDescription>
        </DialogHeader>

        <div className="max-h-80 space-y-1.5 overflow-y-auto py-1">
          {orderedTabs.map((tab, index) => {
            const isDragging = draggedKey === tab.key;
            const isDropBefore = dropTarget?.key === tab.key && dropTarget.position === "before";
            const isDropAfter = dropTarget?.key === tab.key && dropTarget.position === "after";
            const canReorder = orderedTabs.length > 1 && !saving;
            return (
              <div
                key={tab.key}
                draggable={canReorder}
                onDragStart={(event) => {
                  if (!canReorder) return;
                  setDraggedKey(tab.key);
                  event.dataTransfer?.setData("text/plain", tab.key);
                  if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
                }}
                onDragOver={(event) => {
                  if (!draggedKey || draggedKey === tab.key || saving) return;
                  event.preventDefault();
                  const rect = event.currentTarget.getBoundingClientRect();
                  const position = event.clientY - rect.top > rect.height / 2 ? "after" : "before";
                  setDropTarget({ key: tab.key, position });
                }}
                onDragLeave={() => {
                  setDropTarget((current) => (current?.key === tab.key ? null : current));
                }}
                onDrop={(event) => {
                  event.preventDefault();
                  if (!draggedKey || saving) return;
                  const position = dropTarget?.key === tab.key ? dropTarget.position : "before";
                  applyDrop(draggedKey, tab.key, position);
                  setDraggedKey(null);
                  setDropTarget(null);
                }}
                onDragEnd={() => {
                  setDraggedKey(null);
                  setDropTarget(null);
                }}
                className={cn(
                  "flex items-center gap-2 rounded-md border border-border bg-card/50 px-2.5 py-2 text-sm transition-colors",
                  canReorder && "cursor-grab active:cursor-grabbing",
                  isDragging && "opacity-50",
                  isDropBefore && "border-t-2 border-t-primary",
                  isDropAfter && "border-b-2 border-b-primary",
                )}
              >
                <svg
                  viewBox="0 0 16 16"
                  fill="currentColor"
                  className={cn("size-3.5 shrink-0 text-muted-foreground", !canReorder && "opacity-40")}
                  aria-hidden="true"
                >
                  <circle cx="5.5" cy="3.5" r="1.25" />
                  <circle cx="10.5" cy="3.5" r="1.25" />
                  <circle cx="5.5" cy="8" r="1.25" />
                  <circle cx="10.5" cy="8" r="1.25" />
                  <circle cx="5.5" cy="12.5" r="1.25" />
                  <circle cx="10.5" cy="12.5" r="1.25" />
                </svg>
                {tab.icon ? (
                  <Icon name={tab.icon} className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                ) : null}
                <span className="min-w-0 flex-1 truncate font-medium">{tab.title}</span>
                {tab.badge ? (
                  <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{tab.badge}</span>
                ) : null}
                <div className="flex shrink-0 items-center gap-0.5">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 w-7 p-0"
                    disabled={saving || index === 0}
                    aria-label={`Move ${tab.title} up`}
                    title={`Move ${tab.title} up`}
                    onClick={() => moveByOffset(index, -1)}
                  >
                    <Icon name="ChevronUp" className="size-3.5" aria-hidden="true" />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 w-7 p-0"
                    disabled={saving || index === orderedTabs.length - 1}
                    aria-label={`Move ${tab.title} down`}
                    title={`Move ${tab.title} down`}
                    onClick={() => moveByOffset(index, 1)}
                  >
                    <Icon name="ChevronDown" className="size-3.5" aria-hidden="true" />
                  </Button>
                </div>
              </div>
            );
          })}
          {orderedTabs.length <= 1 ? (
            <p className="px-1 pt-1 text-xs text-muted-foreground">
              Only one tab is currently visible in this {SCOPE_LABELS[scopeKind]}.
            </p>
          ) : null}
        </div>

        {error !== null && (
          <p role="alert" className="text-xs text-destructive">{error}</p>
        )}

        <DialogFooter className="gap-2 sm:justify-between">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={saving || !canReset}
            onClick={() => setOrder([...defaultOrder])}
          >
            Reset
          </Button>
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" size="sm" disabled={saving} onClick={onClose}>
              Cancel
            </Button>
            <Button type="button" size="sm" disabled={saving} onClick={() => void handleSave()}>
              {saving ? "Saving…" : "Save"}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
