import { Fragment } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { usePortalScopeProps } from "../lib/portal-scope";
import { Icon } from "@/components/ui/icon";
import { ContextMenuItem, ContextMenuSeparator, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger } from "@/components/ui/context-menu";

export type FileAction = { label: string; disabled?: boolean; run: () => void };
export type FileMenuGroup = { label?: string; actions: FileAction[] };

export function FileMenuItems({ groups }: { groups: readonly FileMenuGroup[] }) {
  return groups.map(({ label, actions }, index) => {
    const items = actions.map(({ label, disabled, run }) => (
      <ContextMenuItem key={label} disabled={disabled} onSelect={run}>{label}</ContextMenuItem>
    ));
    if (label !== undefined) return <ContextMenuSub key={label}>
      <ContextMenuSubTrigger>{label}</ContextMenuSubTrigger>
      <ContextMenuSubContent>{items}</ContextMenuSubContent>
    </ContextMenuSub>;
    return <Fragment key={index}>{index > 0 && <ContextMenuSeparator />}{items}</Fragment>;
  });
}

const dropdownPanel = "z-50 min-w-40 rounded-md border border-border bg-card p-1 text-foreground shadow-md";
const dropdownItem = "flex cursor-pointer items-center rounded-sm px-2 py-1.5 text-sm outline-none data-[highlighted]:bg-state-hover data-[disabled]:opacity-50";

export function FileActionsDropdown({ menus }: { menus: readonly { label: string; groups: FileMenuGroup[] }[] }) {
  const scope = usePortalScopeProps();
  const renderGroups = (groups: FileMenuGroup[]) => groups.map(({ label, actions }, index) => {
    const items = actions.map((action) => <DropdownMenu.Item key={action.label} className={dropdownItem}
      disabled={action.disabled} onSelect={action.run}>{action.label}</DropdownMenu.Item>);
    if (!label) return <Fragment key={index}>{items}</Fragment>;
    return <DropdownMenu.Sub key={label}>
      <DropdownMenu.SubTrigger className={dropdownItem}>{label}<Icon name="ChevronRight" className="ml-auto size-3.5" /></DropdownMenu.SubTrigger>
      <DropdownMenu.Portal><DropdownMenu.SubContent {...scope} className={dropdownPanel} sideOffset={4}>{items}</DropdownMenu.SubContent></DropdownMenu.Portal>
    </DropdownMenu.Sub>;
  });
  return <DropdownMenu.Portal><DropdownMenu.Content {...scope} className={dropdownPanel} align="end" sideOffset={4}>
    {menus.map(({ label, groups }) => <DropdownMenu.Sub key={label}>
      <DropdownMenu.SubTrigger className={dropdownItem}>{label}<Icon name="ChevronRight" className="ml-auto size-3.5" /></DropdownMenu.SubTrigger>
      <DropdownMenu.Portal><DropdownMenu.SubContent {...scope} className={dropdownPanel} sideOffset={4}>
        {renderGroups(groups)}
      </DropdownMenu.SubContent></DropdownMenu.Portal>
    </DropdownMenu.Sub>)}
  </DropdownMenu.Content></DropdownMenu.Portal>;
}
