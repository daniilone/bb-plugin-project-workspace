import { describe, expect, it } from "vitest";
import {
  applyTerminalControl,
  encodeTerminalArrow,
} from "../components/terminal-mobile-input";

describe("terminal mobile input", () => {
  it("encodes arrows for normal and application cursor modes", () => {
    expect(encodeTerminalArrow("left", false)).toBe("\x1b[D");
    expect(encodeTerminalArrow("right", false)).toBe("\x1b[C");
    expect(encodeTerminalArrow("up", false)).toBe("\x1b[A");
    expect(encodeTerminalArrow("down", false)).toBe("\x1b[B");

    expect(encodeTerminalArrow("left", true)).toBe("\x1bOD");
    expect(encodeTerminalArrow("right", true)).toBe("\x1bOC");
    expect(encodeTerminalArrow("up", true)).toBe("\x1bOA");
    expect(encodeTerminalArrow("down", true)).toBe("\x1bOB");
  });

  it("turns a printable key into its control sequence", () => {
    expect(applyTerminalControl("c")).toBe("\x03");
    expect(applyTerminalControl("C")).toBe("\x03");
    expect(applyTerminalControl("d")).toBe("\x04");
    expect(applyTerminalControl("?")).toBe("\x7f");
    expect(applyTerminalControl("[")).toBe("\x1b");
  });

  it("leaves multi-character and non-control input alone", () => {
    expect(applyTerminalControl("hello")).toBe("hello");
    expect(applyTerminalControl("\x1b[A")).toBe("\x1b[A");
    expect(applyTerminalControl("1")).toBe("1");
    expect(applyTerminalControl(" ")).toBe(" ");
  });
});
