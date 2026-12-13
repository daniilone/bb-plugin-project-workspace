export function splitGitPatch(patch: string) {
  const starts = [...patch.matchAll(/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@.*$/gm)].map((match) => match.index);
  if (!patch.startsWith("diff --git ") || starts.length === 0 || [...patch.matchAll(/^diff --git /gm)].length !== 1) return null;
  const header = patch.slice(0, starts[0]);
  if (/^(?:new file|deleted file|old mode|new mode|rename |copy )/m.test(header)) return null;
  return { header, hunks: starts.map((start, index) => patch.slice(start, starts[index + 1])) };
}
