import { useEffect, useMemo, useRef } from "react";
import { toast } from "sonner";

export function useWorkspaceToast(scoped: boolean) {
  const active = useRef(false);
  const displayed = useRef(new Set<string | number>());

  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      for (const id of displayed.current) toast.dismiss?.(id);
      displayed.current.clear();
    };
  }, []);

  return useMemo(() => {
    const call = (method: "success" | "error" | "info", text: string) => {
      if (scoped && !active.current) return;
      if (!scoped) {
        toast[method](text);
        return;
      }
      const forget = (item: { id: string | number }) => displayed.current.delete(item.id);
      const id = toast[method](text, { onDismiss: forget, onAutoClose: forget });
      if (id !== undefined) displayed.current.add(id);
    };
    return {
      success: (text: string) => call("success", text),
      error: (text: string) => call("error", text),
      info: (text: string) => call("info", text),
    };
  }, [scoped]);
}
