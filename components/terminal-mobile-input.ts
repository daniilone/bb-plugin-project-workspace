// Pure helpers for the mobile terminal key bar. Kept separate from the React
// component so the escape-sequence encoding can be tested without xterm.

export type TerminalNavigationKey = "left" | "down" | "up" | "right";

const ARROW_SUFFIXES = { left: "D", down: "B", up: "A", right: "C" } as const;

/**
 * Encode an arrow key the way a real terminal would. Applications that enable
 * DECCKM (application cursor keys) expect `ESC O A` instead of `ESC [ A`.
 */
export function encodeTerminalArrow(
  key: TerminalNavigationKey,
  applicationCursorKeys: boolean,
): string {
  return `\x1b${applicationCursorKeys ? "O" : "["}${ARROW_SUFFIXES[key]}`;
}

/**
 * Turn a single printable key into its Control equivalent (`c` → `^C`).
 * Anything else passes through untouched so the Ctrl modifier never eats
 * pasted text or composed input.
 */
export function applyTerminalControl(data: string): string {
  if (data.length !== 1 || !/^[a-zA-Z@\[\]\\^_?]$/u.test(data)) return data;
  return data === "?" ? "\x7f" : String.fromCharCode(data.toUpperCase().charCodeAt(0) & 0x1f);
}
