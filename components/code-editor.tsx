// CodeMirror 6 host for the remote file editor.
//
// The editor owns its document; `value` is the controlled baseline the parent
// keeps in React state and in the dirty-draft store. CodeMirror's built-in
// find/replace panel is used as-is (Ctrl/Cmd+F, plus Ctrl/Cmd+H to open it with
// the replace row visible), and every language shipped by
// `@codemirror/language-data` is resolved from the filename.
import { useEffect, useMemo, useRef, useState } from "react";
import { basicSetup } from "codemirror";
import {
  HighlightStyle,
  LanguageDescription,
  syntaxHighlighting,
  type TagStyle,
} from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { openSearchPanel } from "@codemirror/search";
import { Compartment, EditorState, Prec, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { tags, type Tag } from "@lezer/highlight";
import { Button } from "./ui/button";
import type { PluginCodeThemeData } from "@get-bb/plugin-sdk/app";

interface EditorColors {
  background: string;
  foreground: string;
  cursor: string;
  selection: string;
  activeLine: string;
  gutter: string;
  gutterActive: string;
  panel: string;
  panelForeground: string;
  border: string;
  input: string;
  inputForeground: string;
  searchMatch: string;
}

const FALLBACK_DARK: EditorColors = {
  background: "#1e1e1e",
  foreground: "#d4d4d4",
  cursor: "#aeafad",
  selection: "#264f78",
  activeLine: "#ffffff0a",
  gutter: "#858585",
  gutterActive: "#c6c6c6",
  panel: "#252526",
  panelForeground: "#cccccc",
  border: "#3c3c3c",
  input: "#3c3c3c",
  inputForeground: "#cccccc",
  searchMatch: "#00ffff8a",
};

const FALLBACK_LIGHT: EditorColors = {
  background: "#ffffff",
  foreground: "#1f2328",
  cursor: "#1f2328",
  selection: "#add6ff",
  activeLine: "#00000008",
  gutter: "#6e7781",
  gutterActive: "#1f2328",
  panel: "#f6f8fa",
  panelForeground: "#1f2328",
  border: "#d0d7de",
  input: "#ffffff",
  inputForeground: "#1f2328",
  searchMatch: "#ffff0054",
};

/** TextMate scopes themes commonly target, mapped to Lezer highlight tags. */
const FUNCTION_NAME = tags.function(tags.variableName);
const CONSTANT_NAME = tags.constant(tags.variableName);
const SPECIAL_VARIABLE = tags.special(tags.variableName);

const SCOPE_TAGS: ReadonlyArray<readonly [string, Tag]> = [
  ["comment", tags.comment],
  ["string.regexp", tags.regexp],
  ["string.special.symbol", tags.special(tags.string)],
  ["string.special.url", tags.url],
  ["string.special", tags.special(tags.string)],
  ["string.escape", tags.escape],
  ["string", tags.string],
  ["constant.numeric", tags.number],
  ["constant.language.boolean", tags.bool],
  ["constant.language.null", tags.null],
  ["constant.language", tags.atom],
  ["constant.character.escape", tags.escape],
  ["constant.character", tags.character],
  ["constant", CONSTANT_NAME],
  ["keyword.operator", tags.operator],
  ["keyword.control", tags.controlKeyword],
  ["keyword.definition", tags.definitionKeyword],
  ["keyword.other.unit", tags.unit],
  ["keyword", tags.keyword],
  ["storage.type", tags.typeName],
  ["storage.modifier", tags.modifier],
  ["storage", tags.keyword],
  ["entity.name.type", tags.typeName],
  ["entity.name.struct", tags.typeName],
  ["entity.name.class", tags.className],
  ["entity.name.namespace", tags.namespace],
  ["entity.name.tag", tags.tagName],
  ["entity.name.function", FUNCTION_NAME],
  ["entity.name.section", tags.heading],
  ["entity.name", tags.name],
  ["entity.other.attribute-name", tags.attributeName],
  ["entity.other.inherited-class", tags.className],
  ["variable.other.property", tags.propertyName],
  ["variable.other", tags.variableName],
  ["variable.parameter", tags.local(tags.variableName)],
  ["variable.function", FUNCTION_NAME],
  ["variable.language", SPECIAL_VARIABLE],
  ["variable.constant", CONSTANT_NAME],
  ["variable", tags.variableName],
  ["support.function", tags.standard(FUNCTION_NAME)],
  ["support.class", tags.standard(tags.className)],
  ["support.type", tags.standard(tags.typeName)],
  ["support.constant", tags.standard(CONSTANT_NAME)],
  ["support.variable", tags.standard(tags.variableName)],
  ["support", tags.standard(tags.name)],
  ["meta.brace", tags.brace],
  ["meta.object-literal.key", tags.propertyName],
  ["meta.function-call", FUNCTION_NAME],
  ["meta.preprocessor", tags.processingInstruction],
  ["meta.tag", tags.tagName],
  ["meta.annotation", tags.annotation],
  ["meta.embedded", tags.meta],
  ["meta", tags.meta],
  ["punctuation.definition.comment", tags.comment],
  ["punctuation.definition.string", tags.string],
  ["punctuation.section", tags.bracket],
  ["punctuation.separator", tags.separator],
  ["punctuation.terminator", tags.punctuation],
  ["punctuation.accessor", tags.punctuation],
  ["punctuation.definition", tags.punctuation],
  ["punctuation", tags.punctuation],
  ["invalid", tags.invalid],
  ["markup.heading", tags.heading],
  ["markup.bold", tags.strong],
  ["markup.italic", tags.emphasis],
  ["markup.strikethrough", tags.strikethrough],
  ["markup.underline.link", tags.link],
  ["markup.underline", tags.link],
  ["markup.quote", tags.quote],
  ["markup.inserted", tags.inserted],
  ["markup.deleted", tags.deleted],
  ["markup.changed", tags.changed],
  ["markup.list", tags.list],
  ["markup.inline.raw", tags.monospace],
  ["markup.raw", tags.monospace],
  ["markup", tags.content],
];

function scopeToTag(scope: string): { tag: Tag; specificity: number } | null {
  // Descendant selectors ("source.js meta.function entity.name.function") are
  // approximated by their most specific segment.
  const last = scope.trim().split(/\s+/).pop() ?? "";
  if (last === "" || last.startsWith("-")) return null;
  let match: readonly [string, Tag] | null = null;
  for (const entry of SCOPE_TAGS) {
    const prefix = entry[0];
    if (last === prefix || last.startsWith(`${prefix}.`)) {
      if (match === null || prefix.length > match[0].length) match = entry;
    }
  }
  return match === null ? null : { tag: match[1], specificity: last.length };
}

function fontStyles(fontStyle: string | undefined): Partial<TagStyle> {
  if (!fontStyle) return {};
  const words = fontStyle.toLowerCase().split(/\s+/);
  const style: Partial<TagStyle> = {};
  if (words.includes("italic")) style.fontStyle = "italic";
  if (words.includes("bold")) style.fontWeight = "bold";
  const decorations: string[] = [];
  if (words.includes("underline")) decorations.push("underline");
  if (words.includes("strikethrough")) decorations.push("line-through");
  if (decorations.length > 0) style.textDecoration = decorations.join(" ");
  return style;
}

function buildHighlightStyle(theme: PluginCodeThemeData | null): HighlightStyle | null {
  if (theme === null || theme.tokenColors.length === 0) return null;

  const byTag = new Map<Tag, { style: Partial<TagStyle>; specificity: number }>();
  for (const rule of theme.tokenColors) {
    const { foreground, background, fontStyle } = rule.settings;
    const style: Partial<TagStyle> = {
      ...(foreground === undefined ? {} : { color: foreground }),
      ...(background === undefined ? {} : { backgroundColor: background }),
      ...fontStyles(fontStyle),
    };
    if (Object.keys(style).length === 0) continue;

    const scopes =
      rule.scope === undefined
        ? []
        : typeof rule.scope === "string"
          ? rule.scope.split(",")
          : rule.scope.flatMap((scope) => scope.split(","));
    for (const raw of scopes) {
      const resolved = scopeToTag(raw);
      if (resolved === null) continue;
      const current = byTag.get(resolved.tag);
      // More specific scopes win; at equal specificity the later rule wins.
      if (current === undefined || resolved.specificity >= current.specificity) {
        byTag.set(resolved.tag, { style, specificity: resolved.specificity });
      }
    }
  }

  if (byTag.size === 0) return null;
  return HighlightStyle.define(
    [...byTag].map(([tag, { style }]) => ({ tag, ...style })),
  );
}

function editorTheme(theme: PluginCodeThemeData | null, mode: "light" | "dark"): Extension {
  const dark = theme === null ? mode === "dark" : theme.type === "dark";
  const fallback = dark ? FALLBACK_DARK : FALLBACK_LIGHT;
  const color = (key: string, fallbackValue: string): string =>
    theme?.colors[key] ?? fallbackValue;

  const background = color("editor.background", fallback.background);
  const foreground =
    theme?.colors["editor.foreground"] ?? theme?.fg ?? fallback.foreground;
  const cursor = color("editorCursor.foreground", fallback.cursor);
  const selection = color("editor.selectionBackground", fallback.selection);
  const activeLine = color("editor.lineHighlightBackground", fallback.activeLine);
  const gutter = color("editorLineNumber.foreground", fallback.gutter);
  const gutterActive = color(
    "editorLineNumber.activeForeground",
    fallback.gutterActive,
  );
  const panel = color("editorWidget.background", fallback.panel);
  const panelForeground = color("editorWidget.foreground", fallback.panelForeground);
  const border = color("editorWidget.border", fallback.border);
  const input = color("input.background", fallback.input);
  const inputForeground = color("input.foreground", fallback.inputForeground);
  const searchMatch = color(
    "editor.selectionHighlightBackground",
    fallback.searchMatch,
  );
  const searchMatchBorder = color("editor.selectionHighlightBorder", border);

  const themeExtension = EditorView.theme(
    {
      "&": {
        height: "100%",
        backgroundColor: background,
        color: foreground,
      },
      "&.cm-focused": { outline: "none" },
      ".cm-scroller": {
        flex: "1 1 auto",
        height: "auto",
        minHeight: 0,
        fontFamily:
          "ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace",
        fontSize: "13px",
        lineHeight: "1.6",
      },
      ".cm-content": {
        padding: "8px 0",
        caretColor: cursor,
      },
      ".cm-line": { padding: "0 12px" },
      ".cm-gutters": {
        backgroundColor: background,
        color: gutter,
        border: "none",
        paddingLeft: "4px",
      },
      ".cm-activeLine": { backgroundColor: activeLine },
      ".cm-activeLineGutter": {
        backgroundColor: activeLine,
        color: gutterActive,
      },
      ".cm-cursor, .cm-dropCursor": { borderLeftColor: cursor },
      "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
        { backgroundColor: selection },
      ".cm-selectionMatch": {
        backgroundColor: searchMatch,
        outline: `1px solid ${searchMatchBorder}`,
      },
      ".cm-searchMatch": {
        backgroundColor: searchMatch,
        outline: `1px solid ${searchMatchBorder}`,
      },
      ".cm-searchMatch.cm-searchMatch-selected": {
        backgroundColor: selection,
      },
      ".cm-panels": { backgroundColor: panel, color: panelForeground },
      ".cm-panels.cm-panels-top": { borderBottom: `1px solid ${border}` },
      ".cm-panels.cm-panels-bottom": { borderTop: `1px solid ${border}` },
      ".cm-panel.cm-search input, .cm-panel.cm-search button, .cm-panel.cm-search label":
        { color: panelForeground, fontSize: "12px" },
      ".cm-panel.cm-search input": {
        backgroundColor: input,
        border: `1px solid ${border}`,
        borderRadius: "4px",
        padding: "1px 4px",
        color: inputForeground,
      },
      ".cm-panel.cm-search button": {
        backgroundColor: "transparent",
        border: `1px solid ${border}`,
        borderRadius: "4px",
        padding: "0 6px",
        cursor: "pointer",
      },
      ".cm-panel.cm-search button:hover": {
        backgroundColor: activeLine,
      },
    },
    { dark },
  );

  const highlightStyle = buildHighlightStyle(theme);
  return highlightStyle === null
    ? themeExtension
    : [themeExtension, syntaxHighlighting(highlightStyle)];
}

function contentAttributes(label: string): Extension {
  return EditorView.contentAttributes.of({
    "aria-label": label,
    spellcheck: "false",
    autocorrect: "off",
    autocapitalize: "off",
  });
}

export type EditorRevealTarget = { line: number; column?: number; endColumn?: number; token?: number };

export interface RemoteCodeEditorProps {
  value: string;
  path: string;
  ariaLabel: string;
  theme: PluginCodeThemeData | null;
  themeMode: "light" | "dark";
  readOnly?: boolean;
  showSearchButton?: boolean;
  extensions?: Extension;
  onLineChange?: (line: number) => void;
  reveal?: EditorRevealTarget;
  contentLoaded?: boolean;
  onChange: (value: string) => void;
  onSave: () => void;
}

export function RemoteCodeEditor({
  value,
  path,
  ariaLabel,
  theme,
  themeMode,
  readOnly = false,
  showSearchButton = false,
  extensions,
  onLineChange,
  reveal,
  contentLoaded = value !== "",
  onChange,
  onSave,
}: RemoteCodeEditorProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const lastAppliedRevealRef = useRef<number | EditorRevealTarget>(undefined);
  const [languageCompartment] = useState(() => new Compartment());
  const [themeCompartment] = useState(() => new Compartment());
  const [attributesCompartment] = useState(() => new Compartment());

  const [extraCompartment] = useState(() => new Compartment());
  const callbacksRef = useRef({ onChange, onSave, onLineChange });
  callbacksRef.current = { onChange, onSave, onLineChange };

  const valueRef = useRef(value);
  valueRef.current = value;
  const ariaLabelRef = useRef(ariaLabel);
  ariaLabelRef.current = ariaLabel;

  const themeExtension = useMemo(
    () => editorTheme(theme, themeMode),
    [theme, themeMode],
  );
  const themeExtensionRef = useRef(themeExtension);
  themeExtensionRef.current = themeExtension;

  // Create the view once. Prop changes are applied by the effects below.
  useEffect(() => {
    const host = hostRef.current;
    if (host === null) return;

    const view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: valueRef.current,
        extensions: [
          extraCompartment.of([]),
          basicSetup,
          EditorView.lineWrapping,
          EditorState.tabSize.of(2),
          languageCompartment.of([]),
          themeCompartment.of(themeExtensionRef.current),
          attributesCompartment.of(contentAttributes(ariaLabelRef.current)),
          Prec.highest(
            keymap.of([
              {
                key: "Mod-s",
                preventDefault: true,
                run: () => {
                  callbacksRef.current.onSave();
                  return true;
                },
              },
              { key: "Mod-f", preventDefault: true, run: openSearchPanel },
              { key: "Mod-h", preventDefault: true, run: openSearchPanel },
            ]),
          ),
          EditorView.updateListener.of((update) => {
            if (update.docChanged && !update.state.readOnly) {
              callbacksRef.current.onChange(update.state.doc.toString());
            }
            if (update.selectionSet || update.docChanged) {
              callbacksRef.current.onLineChange?.(update.state.doc.lineAt(update.state.selection.main.head).number);
            }
          }),
        ],
      }),
    });
    viewRef.current = view;

    return () => {
      viewRef.current = null;
      lastAppliedRevealRef.current = undefined;
      view.destroy();
    };
  }, [attributesCompartment, extraCompartment, languageCompartment, themeCompartment]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: extraCompartment.reconfigure([EditorState.readOnly.of(readOnly), extensions ?? []]),
    });
  }, [extraCompartment, extensions, readOnly]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: themeCompartment.reconfigure(themeExtension),
    });
  }, [themeCompartment, themeExtension]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: attributesCompartment.reconfigure(contentAttributes(ariaLabel)),
    });
  }, [attributesCompartment, ariaLabel]);

  useEffect(() => {
    const view = viewRef.current;
    if (view === null) return;

    const description = LanguageDescription.matchFilename(languages, path);
    view.dispatch({ effects: languageCompartment.reconfigure([]) });
    if (description === null) return;

    let cancelled = false;
    void description.load().then(
      (support) => {
        if (!cancelled && viewRef.current === view) {
          view.dispatch({ effects: languageCompartment.reconfigure(support) });
        }
      },
      () => {
        // An unavailable parser leaves the file as plain text.
      },
    );
    return () => {
      cancelled = true;
    };
  }, [languageCompartment, path]);

  useEffect(() => {
    const view = viewRef.current;
    if (view === null) return;
    const current = view.state.doc.toString();
    if (current !== view.state.toText(value).toString()) {
      view.dispatch({
        changes: { from: 0, to: current.length, insert: value },
      });
    }
  }, [value]);

  useEffect(() => {
    const view = viewRef.current;
    if (view === null || reveal === undefined || !contentLoaded) return;
    const request = reveal.token ?? reveal;
    if (lastAppliedRevealRef.current === request) return;

    const doc = view.state.doc;
    const line = doc.line(Math.min(Math.max(1, reveal.line), doc.lines));
    const from = line.from + Math.min(Math.max(0, (reveal.column ?? 1) - 1), line.length);
    const to = reveal.endColumn
      ? line.from + Math.min(Math.max(0, reveal.endColumn - 1), line.length)
      : from;
    view.dispatch({
      selection: { anchor: from, head: Math.max(from, to) },
      effects: EditorView.scrollIntoView(from, { y: "center" }),
    });
    lastAppliedRevealRef.current = request;
    view.focus();
  }, [reveal, value, contentLoaded]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      {showSearchButton && (
        <div className="flex shrink-0 justify-end border-b border-border px-2">
          <Button type="button" variant="ghost" size="sm" className="h-7" title="Find in file (Ctrl+F)" onClick={() => {
            if (viewRef.current !== null) openSearchPanel(viewRef.current);
          }}>Find in file</Button>
        </div>
      )}
      <div
        ref={hostRef}
        className="min-h-0 w-full flex-1 overflow-hidden bg-background"
        data-bb-sshfs-code-editor=""
      />
    </div>
  );
}
