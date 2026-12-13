import type { Extension } from "@codemirror/state";
import { EditorView, gutter, GutterMarker } from "@codemirror/view";
import { gitChangeLabels, type GitLineChange } from "./git-file-data";

class GitChangeMarker extends GutterMarker {
  constructor(
    private readonly kind: GitLineChange["kind"],
    private readonly label: string,
    private readonly open: () => void,
  ) { super(); }

  toDOM() {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `cm-git-mark cm-git-${this.kind}`;
    button.title = this.label;
    button.setAttribute("aria-label", this.label);
    button.tabIndex = -1;
    button.addEventListener("mousedown", (event) => event.stopPropagation());
    button.addEventListener("click", this.open);
    return button;
  }
}

export function gitEditorGutter(changes: readonly GitLineChange[], onOpen: (index: number) => void): Extension {
  const markers = changes.map((change, index) => {
    const lines = change.start === change.end ? `line ${change.start}` : `lines ${change.start}–${change.end}`;
    const label = change.kind === "deleted" ? `Deleted lines near ${lines}` : `${gitChangeLabels[change.kind]} ${lines}`;
    const open = () => onOpen(index);
    return new GitChangeMarker(change.kind, label, open);
  });
  return [
    gutter({
      class: "cm-git-gutter",
      lineMarker: (view, line) => {
        const number = view.state.doc.lineAt(line.from).number;
        let low = 0;
        let high = changes.length;
        while (low < high) {
          const middle = Math.floor((low + high) / 2);
          const change = changes[middle];
          if (number < change.start) high = middle;
          else if (number > change.end) low = middle + 1;
          else return markers[middle];
        }
        return null;
      },
    }),
    EditorView.theme({
      ".cm-git-gutter": { minWidth: "12px" },
      ".cm-git-gutter .cm-gutterElement": { position: "relative" },
      ".cm-git-mark": { position: "absolute", inset: "0", width: "100%", cursor: "pointer", border: "0", background: "transparent" },
      ".cm-git-mark::before": { content: '""', position: "absolute", inset: "0 4px", background: "currentColor" },
      ".cm-git-mark:hover::before, .cm-git-mark:focus-visible::before": { insetInline: "2px" },
      ".cm-git-added": { color: "#2ea043" },
      ".cm-git-modified": { color: "#388bfd" },
      ".cm-git-deleted": { color: "#f85149" },
      ".cm-git-deleted::before": { inset: "0 2px auto", height: "4px" },
    }),
  ];
}
