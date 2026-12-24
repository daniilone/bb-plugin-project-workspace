export function validateGitignorePath(path: string) {
  if (/[\r\n\t]/.test(path) || path.split("/").some((part) => part.toLowerCase() === ".git") ||
    path.split("/").at(-1)?.toLowerCase() === ".gitignore") {
    throw new Error("This path cannot be changed through the .gitignore menu.");
  }
}

export function setGitignoreRule(content: string, name: string, directory: boolean, ignored: boolean) {
  const literal = "/" + name.replace(/[\\*?[\] ]/g, "\\$&") + (directory ? "/" : "");
  const rule = ignored ? literal : "!" + literal;
  const newline = content.includes("\r\n") ? "\r\n" : "\n";
  const opposite = ignored ? "!" + literal : literal;
  const end = content.endsWith("\r\n") ? content.length - 2 : content.endsWith("\n") ? content.length - 1 : content.length;
  const start = content.lastIndexOf("\n", end - 1) + 1;
  if (content.slice(start, end) === opposite) {
    return content.slice(0, start) + rule + (content.slice(end) || newline);
  }
  const prefix = content !== "" && !content.endsWith("\n") ? newline : "";
  return content + prefix + rule + newline;
}
