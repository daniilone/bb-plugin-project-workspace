import { describe, expect, it } from "vitest";
import { formatTerminalTarget } from "../components/utils";

describe("formatTerminalTarget", () => {
  it("renders user@host:port", () => {
    expect(
      formatTerminalTarget({ user: "deploy", host: "example.com", port: 2222 }),
    ).toBe("deploy@example.com:2222");
  });

  it("defaults the port to SSH's 22", () => {
    expect(formatTerminalTarget({ user: "deploy", host: "example.com" })).toBe(
      "deploy@example.com:22",
    );
    expect(formatTerminalTarget({ host: "example.com" })).toBe("example.com:22");
  });
});
