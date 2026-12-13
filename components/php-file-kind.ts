import { languages } from "@codemirror/language-data";

export const PHP_ICON_READ_BYTES = 64 * 1024;

const phpExtension = /\.(?:php[34578]?|phtml|phps)$/i;
const phpTemplate = /\.(?:blade|inky)\.php$/i;

export function isPhpFile(name: string): boolean {
  return phpExtension.test(name) && !phpTemplate.test(name);
}

const declarations = new Map<string, PhpKind>([
  ["ClassDeclaration", "class"],
  ["InterfaceDeclaration", "interface"],
  ["TraitDeclaration", "trait"],
  ["EnumDeclaration", "enum"],
]);

export type PhpKind = "class" | "interface" | "trait" | "enum" | "script";

export async function detectPhpKind(source: string, fileName: string): Promise<PhpKind> {
  const php = languages.find(({ name }) => name === "PHP");
  if (!php) return "script";
  const { language } = await php.load();
  const baseName = fileName.replace(phpExtension, "").toLowerCase();
  let first: PhpKind | undefined;
  let matchingName: PhpKind | undefined;
  language.parser.parse(source.slice(0, PHP_ICON_READ_BYTES)).iterate({
    enter(node) {
      if (matchingName !== undefined) return false;
      const kind = declarations.get(node.name);
      const name = kind === undefined ? undefined : node.node.getChild("Name");
      if (kind === undefined || !name) return;
      first ??= kind;
      if (source.slice(name.from, name.to).toLowerCase() === baseName) matchingName = kind;
      return false;
    },
  });
  return matchingName ?? first ?? "script";
}
