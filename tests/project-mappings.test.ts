import { describe, expect, it } from "vitest";
import { isExcluded, mappingsInRepository, matchMapping } from "../components/compare-files";
import { mappingPath } from "../components/project-folders";

describe("project mappings in a nested repository", () => {
  it("projects both sides while preserving the original mapping precedence", () => {
    const mappings = mappingsInRepository([
      { id: "all", name: "All", localRoot: "", remoteRoot: "deploy" },
      { id: "packages", name: "Packages", localRoot: "packages", remoteRoot: "plugins" },
      { id: "web", name: "Web", localRoot: "web", remoteRoot: "deploy/packages/plugin/public" },
    ], "packages/plugin");

    const local = matchMapping(mappings, "local", "src/app.ts")!;
    expect(mappingPath(local.mapping.remoteRoot, local.relative)).toBe("plugins/plugin/src/app.ts");

    const server = matchMapping(mappings, "remote", "deploy/packages/plugin/src/app.ts")!;
    expect(mappingPath(server.mapping.localRoot!, server.relative)).toBe("src/app.ts");
    expect(matchMapping(mappings, "remote", "deploy/packages/sibling/index.ts")?.mapping.localRoot).toBeUndefined();
    expect(matchMapping(mappings, "remote", "deploy/packages/plugin/public/index.ts")?.mapping).toMatchObject({
      id: "web",
      localRoot: undefined,
    });
  });

  it("preserves inherited exclusions and includes descendants with explicit exceptions", () => {
    const mappings = mappingsInRepository([{
      id: "all", name: "All", localRoot: "", remoteRoot: "deploy",
      comparisonExcludes: ["packages", "packages/plugin/src/generated"],
      comparisonIncludes: ["packages/plugin/src"],
    }], "packages/plugin");

    expect(isExcluded(matchMapping(mappings, "local", "README.md")!)).toBe(true);
    expect(isExcluded(matchMapping(mappings, "local", "src/app.ts")!)).toBe(false);
    expect(isExcluded(matchMapping(mappings, "local", "src/generated/index.ts")!)).toBe(true);
  });
});
