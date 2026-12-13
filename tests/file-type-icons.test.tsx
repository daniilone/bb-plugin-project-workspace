// @vitest-environment jsdom
import { File as NodeFile } from "node:buffer";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileTypeIcon, LocalFileTypeIcon, PhpFileTypeIcon } from "../components/file-type-icon";

vi.mock("../components/ui/icon", () => ({
  Icon: ({ name }: { name: string }) => <span data-icon={name} />,
}));

afterEach(cleanup);

describe("file type icons", () => {
  it.each([
    ["index.MJS", "JavaScript", "javascript"],
    ["types.d.ts", "TypeScript declarations", "typescript-def"],
    ["README.md", "Readme", "readme"],
    ["notes.txt", "Plain text", "document"],
    ["archive.tar.gz", "Archive", "zip"],
    ["views/page.blade.php", "Blade template", "laravel"],
    [".env.local", "Environment variables", "tune"],
    ["report.PDF", "PDF", "pdf"],
    ["package.json", "Node.js package", "nodejs"],
    ["vendor\\COMPOSER.JSON", "Composer manifest", "json"],
    ["composer.lock", "Composer lockfile", "lock"],
    ["settings.json", "JSON", "json"],
    ["config/vite.config.ts", "vite.config.ts", "vite"],
    ["pnpm-lock.yaml", "pnpm-lock.yaml", "pnpm"],
    ["docker-compose.yaml", "Docker Compose", "docker"],
    ["Dockerfile.md", "Markdown", "markdown"],
    ["views/mail.inky.php", "Inky template", "laravel"],
    ["styles/a.inc", "Include file", "file"],
    ["auth.key", "Key or Keynote presentation", "file"],
    ["design.ai", "Design file", "adobe-illustrator"],
  ])("labels %s by its filename", (name, title, icon) => {
    render(<FileTypeIcon name={name} />);
    const image = screen.getByTitle(title).querySelector("img");
    expect(image?.dataset.fileIcon).toBe(icon);
    expect(image?.getAttribute("src")).toMatch(/^data:image\/svg\+xml,%3Csvg/);
  });

  it.each([
    ["<?php namespace App; final class Service {}", "PHP class", "C"],
    ["<?php namespace App { interface Service {} }", "PHP interface", "I"],
    ["<?php trait Service {}", "PHP trait", "T"],
    ["<?php enum Service: string { case Up = 'up'; }", "PHP enum", "E"],
    ["<?php class Other {} interface Service {}", "PHP interface", "I"],
  ])("labels the named declaration in %s", async (source, title, badge) => {
    const file = {
      kind: "file" as const,
      name: "Service.php",
      getFile: async () => new NodeFile([source], "Service.php") as File,
      createWritable: async () => new WritableStream(),
    };
    render(<LocalFileTypeIcon file={file} />);
    const icon = await screen.findByTitle(title);
    expect(icon.querySelector("img")?.dataset.fileIcon).toBe("php_elephant");
    expect(icon.querySelector("[data-php-badge]")?.getAttribute("data-php-badge")).toBe(badge);
  });

  it("keeps the PHP icon for a script with comments, strings and an anonymous class", async () => {
    const source = '<?php /* interface Fake {} */ $x = "class Fake {}"; new class {};';
    const { detectPhpKind } = await import("../components/php-file-kind");
    expect(await detectPhpKind(source, "script.php")).toBe("script");
  });

  it("shows a PHP icon when the source is unreadable", async () => {
    const read = vi.fn().mockRejectedValue(new Error("Removed"));
    render(<PhpFileTypeIcon name="unreadable.php" read={read} />);
    expect(await screen.findByTitle("PHP")).toBeTruthy();
    expect(read).toHaveBeenCalledOnce();
  });
});
