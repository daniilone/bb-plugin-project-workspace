// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

// The host owns the real icon runtime; render a plain marker instead so the
// key bar can be exercised in isolation.
vi.mock("../components/ui/icon", () => ({
  Icon: ({ name }: { name: string }) => <span data-icon={name} />,
}));

import { TerminalMobileControls } from "../components/terminal-mobile-controls";

afterEach(cleanup);

function setup(overrides: Partial<Parameters<typeof TerminalMobileControls>[0]> = {}) {
  const onArrow = vi.fn();
  const onControlChange = vi.fn();
  const onInput = vi.fn();
  const onKeyboardToggle = vi.fn();
  const onPaste = vi.fn();
  const props = {
    controlActive: false,
    disabled: false,
    onArrow,
    onControlChange,
    onInput,
    onKeyboardToggle,
    onPaste,
    ...overrides,
  };
  render(<TerminalMobileControls {...props} />);
  return { onArrow, onControlChange, onInput, onKeyboardToggle, onPaste };
}

describe("TerminalMobileControls", () => {
  it("sends Esc, Tab, Enter, and arrow keys", () => {
    const props = setup();

    fireEvent.click(screen.getByRole("button", { name: "Escape" }));
    expect(props.onInput).toHaveBeenLastCalledWith("\x1b");

    fireEvent.click(screen.getByRole("button", { name: "Tab" }));
    expect(props.onInput).toHaveBeenLastCalledWith("\t");

    fireEvent.click(screen.getByRole("button", { name: "Enter" }));
    expect(props.onInput).toHaveBeenLastCalledWith("\r");

    fireEvent.click(screen.getByRole("button", { name: "Arrow left" }));
    fireEvent.click(screen.getByRole("button", { name: "Arrow right" }));
    expect(props.onArrow).toHaveBeenNthCalledWith(1, "left");
    expect(props.onArrow).toHaveBeenNthCalledWith(2, "right");
  });

  it("toggles the Ctrl modifier", () => {
    const props = setup();
    fireEvent.click(screen.getByRole("button", { name: "Control for next key" }));
    expect(props.onControlChange).toHaveBeenCalledWith(true);
  });

  it("reveals the secondary keys from More", () => {
    const props = setup();
    expect(screen.queryByRole("button", { name: "Interrupt (Control C)" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "More terminal keys" }));
    fireEvent.click(screen.getByRole("button", { name: "Interrupt (Control C)" }));
    expect(props.onInput).toHaveBeenLastCalledWith("\x03");

    fireEvent.click(screen.getByRole("button", { name: "Paste" }));
    expect(props.onPaste).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Show or hide keyboard" }));
    expect(props.onKeyboardToggle).toHaveBeenCalledTimes(1);
  });

  it("disables every key until the session is ready", () => {
    setup({ disabled: true });
    for (const button of screen.getAllByRole("button")) {
      expect((button as HTMLButtonElement).disabled).toBe(true);
    }
  });
});
