import { LanguageDescription, LanguageSupport, StreamLanguage } from "@codemirror/language";

type DotenvState = {
  phase: "key" | "value" | "trailing";
  quote: string;
};

const dotenv = StreamLanguage.define<DotenvState>({
  name: "dotenv",
  languageData: { commentTokens: { line: "#" } },
  startState: () => ({ phase: "key", quote: "" }),
  token(stream, state) {
    if (!state.quote) {
      if (stream.sol()) state.phase = "key";
      if (stream.eatSpace()) return null;
      if (stream.eat("#")) {
        stream.skipToEnd();
        return "lineComment";
      }

      if (state.phase === "key") {
        if (stream.match(/export(?=\s+[\w.-]+\s*=)/)) return "keyword";
        if (stream.match(/[\w.-]+(?=\s*=)/)) return "variableName.definition";
        if (stream.eat("=")) {
          state.phase = "value";
          return "operator";
        }
      }

      if (state.phase !== "value") {
        stream.skipToEnd();
        return null;
      }

      state.phase = "trailing";
      state.quote = stream.eat(/["'`]/) ?? "";
      if (!state.quote) {
        stream.match(/[^#]+/);
        return "string";
      }
    }

    while (!stream.eol()) {
      const char = stream.next();
      if (char === state.quote) {
        state.quote = "";
        break;
      }
      if (char === "\\" && state.quote !== "'") stream.next();
    }
    return "string";
  },
});

export const dotenvLanguage = LanguageDescription.of({
  name: "Dotenv",
  filename: /(?:^|[/\\])(?:\.env(?:\.[^/\\]+)?|[^/\\]+\.env)$/i,
  support: new LanguageSupport(dotenv),
});
