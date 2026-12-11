// Mobile-only key bar for the remote terminal. It mirrors the built-in BB
// terminal: a always-visible row (Esc, Tab, Ctrl, arrows, Enter, More) plus an
// expandable row with the less frequent keys (^C, ^D, Home, End, Paste,
// keyboard toggle).
import { useState, type ReactNode } from "react";
import { Icon } from "./ui/icon";
import { cn } from "@/lib/utils";
import type { TerminalNavigationKey } from "./terminal-mobile-input";

interface TerminalMobileControlsProps {
  controlActive: boolean;
  disabled: boolean;
  onArrow: (key: TerminalNavigationKey) => void;
  onControlChange: (active: boolean) => void;
  onInput: (data: string) => void;
  onKeyboardToggle: () => void;
  onPaste: () => void;
}

function Key({
  label,
  children,
  onPress,
  active = false,
  toggle = false,
  disabled,
  className,
}: {
  label: string;
  children: ReactNode;
  onPress: () => void;
  active?: boolean;
  toggle?: boolean;
  disabled: boolean;
  className?: string;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={toggle ? active : undefined}
      disabled={disabled}
      // Keep the xterm textarea focused: a normal tap would blur it and
      // dismiss the soft keyboard before the key could be delivered.
      onPointerDown={(event) => event.preventDefault()}
      onClick={onPress}
      className={cn(
        "flex h-11 min-w-0 flex-1 touch-manipulation items-center justify-center rounded-md font-mono text-xs font-medium text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground active:bg-state-active active:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-40",
        active && "bg-state-active text-foreground",
        className,
      )}
    >
      {children}
    </button>
  );
}

export function TerminalMobileControls({
  controlActive,
  disabled,
  onArrow,
  onControlChange,
  onInput,
  onKeyboardToggle,
  onPaste,
}: TerminalMobileControlsProps) {
  const [expanded, setExpanded] = useState(false);
  const keyProps = { disabled };
  return (
    <div
      role="group"
      aria-label="Terminal keyboard controls"
      data-project-workspace-terminal-mobile-controls=""
      className="shrink-0 border-t border-border/50 bg-sidebar px-2 py-1 pb-[max(0.25rem,env(safe-area-inset-bottom))]"
    >
      {expanded ? (
        <div className="mb-1 flex gap-1">
          <Key {...keyProps} label="Interrupt (Control C)" onPress={() => onInput("\x03")}>
            ^C
          </Key>
          <Key {...keyProps} label="End of input (Control D)" onPress={() => onInput("\x04")}>
            ^D
          </Key>
          <Key {...keyProps} label="Home" onPress={() => onInput("\x1b[H")}>
            Home
          </Key>
          <Key {...keyProps} label="End" onPress={() => onInput("\x1b[F")}>
            End
          </Key>
          <Key {...keyProps} label="Paste" onPress={onPaste}>
            Paste
          </Key>
          <Key {...keyProps} label="Show or hide keyboard" onPress={onKeyboardToggle}>
            <Icon name="Keyboard" className="size-4" />
          </Key>
        </div>
      ) : null}
      <div className="flex gap-1">
        <Key {...keyProps} label="Escape" onPress={() => onInput("\x1b")}>
          Esc
        </Key>
        <Key {...keyProps} label="Tab" onPress={() => onInput("\t")}>
          Tab
        </Key>
        <Key
          {...keyProps}
          label="Control for next key"
          toggle
          active={controlActive}
          onPress={() => onControlChange(!controlActive)}
        >
          Ctrl
        </Key>
        <div className="flex min-w-0 flex-[4] gap-1">
          <Key {...keyProps} label="Arrow left" onPress={() => onArrow("left")}>
            <Icon name="ArrowLeft" className="size-4" />
          </Key>
          <Key {...keyProps} label="Arrow down" onPress={() => onArrow("down")}>
            <Icon name="ArrowDown" className="size-4" />
          </Key>
          <Key {...keyProps} label="Arrow up" onPress={() => onArrow("up")}>
            <Icon name="ArrowUp" className="size-4" />
          </Key>
          <Key {...keyProps} label="Arrow right" onPress={() => onArrow("right")}>
            <Icon name="ArrowRight" className="size-4" />
          </Key>
        </div>
        <Key {...keyProps} label="Enter" onPress={() => onInput("\r")}>
          <Icon name="CornerDownLeft" className="size-4" />
        </Key>
        <Key
          {...keyProps}
          label="More terminal keys"
          toggle
          active={expanded}
          onPress={() => setExpanded(!expanded)}
        >
          <Icon name="MoreHorizontal" className="size-4" />
        </Key>
      </div>
    </div>
  );
}
