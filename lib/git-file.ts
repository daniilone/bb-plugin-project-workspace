import type { GitAnnotation, GitFile, GitTreeStatus } from "./git-contract";

export function treeStatus(file: GitFile): GitTreeStatus {
  if (file.conflict) return "conflict";
  if (file.untracked) return "untracked";
  if (file.working === "D" || file.index === "D") return "deleted";
  if (file.index === "R" || file.working === "R") return "renamed";
  if (file.index === "A") return "added";
  return file.working === "." ? "staged" : "modified";
}

export function parseGitBlame(output: string): GitAnnotation[] {
  const annotations: GitAnnotation[] = [];
  const commits = new Map<string, Pick<GitAnnotation, "author" | "date" | "subject">>();
  let block: Pick<GitAnnotation, "sha" | "start" | "count"> | undefined;
  let metadata = { author: "", date: 0, subject: "" };
  for (const line of output.split("\n")) {
    if (!block) {
      const header = /^([a-f0-9]{40}|[a-f0-9]{64}) \d+ (\d+) (\d+)$/.exec(line);
      if (header) {
        block = { sha: header[1], start: Number(header[2]), count: Number(header[3]) };
        metadata = { author: "", date: 0, subject: "" };
      }
    } else if (line.startsWith("author ")) metadata.author = line.slice(7);
    else if (line.startsWith("author-time ")) metadata.date = Number(line.slice(12));
    else if (line.startsWith("summary ")) metadata.subject = line.slice(8);
    else if (line.startsWith("filename ")) {
      const commit = commits.get(block.sha) ?? metadata;
      commits.set(block.sha, commit);
      annotations.push({ ...block, ...commit });
      block = undefined;
    }
  }
  return annotations.sort((a, b) => a.start - b.start);
}
