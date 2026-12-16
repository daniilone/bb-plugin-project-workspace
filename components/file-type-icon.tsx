import { useCallback, useEffect, useRef, useState, type Ref } from "react";
import { Icon } from "@/components/ui/icon";
import { detectPhpKind, isPhpFile, PHP_ICON_READ_BYTES, type PhpKind } from "./php-file-kind";
import type { LocalFileHandle } from "./local-files";
// Material Icon Theme 5.41.0 (MIT), vendored in assets/material-icons.
import materialIcons from "../assets/material-icons/icons.json";
import associations from "../assets/material-icons/associations.json";

type IconId = keyof typeof materialIcons;
type FileType = { label: string; icon: IconId; badge?: string };
type Format = [extensions: string, label: string, icon: IconId];

const formats: Format[] = [
  ["js mjs cjs", "JavaScript", "javascript"],
  ["jsx", "JavaScript JSX", "react"],
  ["ts mts cts", "TypeScript", "typescript"],
  ["tsx", "TypeScript JSX", "react_ts"],
  ["d.ts d.mts d.cts", "TypeScript declarations", "typescript-def"],
  ["vue", "Vue", "vue"],
  ["svelte", "Svelte", "svelte"],
  ["astro", "Astro", "astro"],
  ["html htm xhtml", "HTML", "html"],
  ["css", "CSS", "css"],
  ["scss sass", "Sass", "sass"],
  ["less styl", "Stylesheet", "less"],
  ["blade.php", "Blade template", "laravel"],
  ["inky.php", "Inky template", "laravel"],
  ["twig liquid hbs handlebars mustache ejs pug njk", "Template", "template"],
  ["py pyw pyi", "Python", "python"],
  ["ipynb", "Jupyter notebook", "jupyter"],
  ["rb rake gemspec", "Ruby", "ruby"],
  ["go", "Go", "go"],
  ["rs", "Rust", "rust"],
  ["java class jar", "Java", "java"],
  ["kt kts", "Kotlin", "kotlin"],
  ["scala sc", "Scala", "scala"],
  ["groovy gradle", "Groovy", "groovy"],
  ["c", "C", "c"],
  ["h hpp hxx hh", "C/C++ header", "h"],
  ["cpp cc cxx c++", "C++", "cpp"],
  ["cs csx", "C#", "csharp"],
  ["vb vbproj", "Visual Basic", "visualstudio"],
  ["fs fsx fsi", "F#", "fsharp"],
  ["swift", "Swift", "swift"],
  ["mm", "Objective-C++", "objective-cpp"],
  ["dart", "Dart", "dart"],
  ["lua", "Lua", "lua"],
  ["zig", "Zig", "zig"],
  ["ex exs", "Elixir", "elixir"],
  ["erl hrl", "Erlang", "erlang"],
  ["hs lhs", "Haskell", "haskell"],
  ["ml mli", "OCaml", "ocaml"],
  ["clj cljs cljc edn", "Clojure", "clojure"],
  ["lisp el scm rkt", "Lisp / Scheme", "lisp"],
  ["r rmd", "R", "r"],
  ["jl", "Julia", "julia"],
  ["pl pm", "Perl", "perl"],
  ["sh bash zsh fish ksh", "Shell", "console"],
  ["ps1 psm1 psd1", "PowerShell", "powershell"],
  ["bat cmd", "Windows batch", "console"],
  ["vim", "Vim script", "vim"],
  ["asm s", "Assembly", "assembly"],
  ["wasm wat", "WebAssembly", "webassembly"],
  ["sql", "SQL", "database"],
  ["sqlite sqlite3 db mdb accdb duckdb", "Database", "database"],
  ["graphql gql", "GraphQL", "graphql"],
  ["proto", "Protocol Buffers", "proto"],
  ["json jsonc json5 jsonl ndjson", "JSON", "json"],
  ["yaml yml", "YAML", "yaml"],
  ["toml ini cfg conf cnf properties plist", "Configuration", "settings"],
  ["xml xsd xsl xslt rss atom", "XML", "xml"],
  ["tf tfvars", "Terraform", "terraform"],
  ["nix", "Nix", "nix"],
  ["lock", "Lockfile", "lock"],
  ["md markdown mdx mkd", "Markdown", "markdown"],
  ["txt text", "Plain text", "document"],
  ["rst adoc asciidoc org", "Documentation", "markdown"],
  ["log", "Log", "log"],
  ["pdf", "PDF", "pdf"],
  ["doc docx odt rtf pages", "Document", "word"],
  ["xls xlsx xlsm ods numbers", "Spreadsheet", "table"],
  ["csv tsv", "Delimited data", "table"],
  ["ppt pptx odp", "Presentation", "powerpoint"],
  ["tex bib sty", "LaTeX", "tex"],
  ["epub mobi azw azw3", "E-book", "epub"],
  ["png jpg jpeg jfif gif webp avif heic heif tiff tif bmp ico icns raw dng", "Image", "image"],
  ["svg svgz", "Vector image", "svg"],
  ["psd ai eps fig sketch xcf kra", "Design file", "adobe-photoshop"],
  ["mp3 wav flac aac m4a ogg opus aiff mid midi", "Audio", "audio"],
  ["mp4 m4v mkv mov avi webm wmv mpeg mpg", "Video", "video"],
  ["srt vtt ass", "Subtitles", "subtitles"],
  ["zip rar 7z tar tar.gz tar.bz2 tar.xz tar.zst tgz tbz2 txz gz bz2 xz zst phar", "Archive", "zip"],
  ["ttf otf woff woff2 eot", "Font", "font"],
  ["pem crt cer csr der p12 pfx", "Certificate", "key"],
  ["exe msi app dmg apk deb rpm appimage iso", "Application or installer", "exe"],
  ["dll so dylib lib a o", "Binary library or object file", "dll"],
  ["stl step stp fbx gltf glb blend 3mf dwg dxf", "3D model or CAD drawing", "3d"],
  ["parquet arrow feather avro orc", "Data file", "database"],
  ["patch diff", "Patch", "git"],
];

const extensionTypes = new Map<string, FileType>();
for (const [extensions, label, icon] of formats) {
  const type = { label, icon };
  for (const extension of extensions.split(" ")) extensionTypes.set(extension, type);
}

const namedTypes = new Map<string, FileType>([
  ["readme", { label: "Readme", icon: "readme" }],
  ["readme.md", { label: "Readme", icon: "readme" }],
  ["docker-compose.yml", { label: "Docker Compose", icon: "docker" }],
  ["docker-compose.yaml", { label: "Docker Compose", icon: "docker" }],
  ["compose.yml", { label: "Docker Compose", icon: "docker" }],
  ["compose.yaml", { label: "Docker Compose", icon: "docker" }],
  ["license", { label: "License", icon: "license" }],
  ["licence", { label: "License", icon: "license" }],
  ["copying", { label: "License", icon: "license" }],
  ["makefile", { label: "Makefile", icon: "makefile" }],
  ["gnumakefile", { label: "Makefile", icon: "makefile" }],
  ["cmakelists.txt", { label: "CMake", icon: "cmake" }],
  ["gemfile", { label: "Gemfile", icon: "gemfile" }],
  ["rakefile", { label: "Rakefile", icon: "ruby" }],
  [".editorconfig", { label: "Editor configuration", icon: "editorconfig" }],
  [".npmrc", { label: "npm configuration", icon: "npm" }],
  [".env.local", { label: "Environment variables", icon: "tune" }],
  [".nvmrc", { label: "Node.js version", icon: "nodejs" }],
  [".htaccess", { label: "Apache configuration", icon: "settings" }],
  [".bashrc", { label: "Bash configuration", icon: "console" }],
  [".zshrc", { label: "Zsh configuration", icon: "console" }],
  ["package.json", { label: "Node.js package", icon: "nodejs" }],
  ["package-lock.json", { label: "npm lockfile", icon: "npm" }],
  ["tsconfig.json", { label: "TypeScript configuration", icon: "tsconfig" }],
  ["phpunit.xml", { label: "PHPUnit configuration", icon: "phpunit" }],
  ["phpunit.xml.dist", { label: "PHPUnit configuration", icon: "phpunit" }],
  ["composer.json", { label: "Composer manifest", icon: "json" }],
  ["composer.lock", { label: "Composer lockfile", icon: "lock" }],
]);

const phpTypes: Record<PhpKind, { label: string; badge?: string }> = {
  class: { label: "PHP class", badge: "C" },
  interface: { label: "PHP interface", badge: "I" },
  trait: { label: "PHP trait", badge: "T" },
  enum: { label: "PHP enum", badge: "E" },
  script: { label: "PHP" },
};

const themeNames = new Map(Object.entries(associations.fileNames) as [string, IconId][]);
const themeExtensions = new Map(Object.entries(associations.fileExtensions) as [string, IconId][]);
const extensionOverrides = new Map<string, FileType>([
  ["pl", { label: "Perl", icon: "perl" }],
  ["m", { label: "Objective-C or MATLAB source", icon: "file" }],
  ["inc", { label: "Include file", icon: "file" }],
  ["key", { label: "Key or Keynote presentation", icon: "file" }],
  ["obj", { label: "Object file or 3D model", icon: "file" }],
  ["eps", { label: "EPS vector image", icon: "svg" }],
]);

function fileType(name: string, phpKind: PhpKind): FileType | undefined {
  const base = name.split(/[/\\]/).at(-1)?.toLowerCase() ?? "";
  const named = namedTypes.get(base);
  if (named) return named;
  const namedIcon = themeNames.get(base);
  if (namedIcon) return { label: base, icon: namedIcon };

  // Check compound suffixes before shorter ones, for example .blade.php before .php.
  for (let dot = base.indexOf(".", 1); dot !== -1; dot = base.indexOf(".", dot + 1)) {
    const extension = base.slice(dot + 1);
    if (!extension.includes(".") && isPhpFile(base)) {
      return { ...phpTypes[phpKind], icon: "php_elephant" };
    }
    const override = extensionOverrides.get(extension);
    if (override) return override;
    const fallback = extensionTypes.get(extension);
    const icon = themeExtensions.get(extension);
    if (icon) return { label: fallback?.label ?? "." + extension, icon };
    if (fallback) return fallback;
  }

  if (/^\.env(?:\.|$)/.test(base)) return { label: "Environment variables", icon: "tune" };
  if (/^(?:dockerfile|containerfile)(?:\.|$)|\.dockerfile$|^\.dockerignore$/.test(base)) {
    return { label: "Container configuration", icon: "docker" };
  }
  return undefined;
}

const iconSources = new Map<IconId, string>();

function iconSource(icon: IconId): string {
  const known = iconSources.get(icon);
  if (known) return known;
  const source = "data:image/svg+xml," + encodeURIComponent(materialIcons[icon]);
  iconSources.set(icon, source);
  return source;
}

export function FileTypeIcon({ name, phpKind = "script", kind = "file", iconRef, gitRepository }: {
  name: string;
  phpKind?: PhpKind;
  kind?: "dir" | "file" | "link" | "other";
  iconRef?: Ref<HTMLSpanElement>;
  gitRepository?: boolean;
}) {
  const type = kind === "file" ? fileType(name, phpKind) : undefined;
  const icon = kind === "dir" ? "folder" : type?.icon ?? "file";
  const badge = type?.badge;
  return (
    <span ref={iconRef} aria-hidden="true" title={gitRepository ? "Git repository" : type?.label} className="relative inline-flex h-5 w-6 shrink-0 items-center justify-center">
      {kind === "link" ? (
        <Icon name="Link" className="size-4 text-muted-foreground" />
      ) : kind === "dir" && gitRepository ? (
        <span data-file-icon="git-folder" className="relative size-[18px] shrink-0">
          <img src={iconSource("git")} alt="" draggable={false} width={15} height={15} className="absolute left-0 top-0" />
          <img src={iconSource("folder")} alt="" draggable={false} width={10} height={10} className="absolute bottom-0 right-0" />
        </span>
      ) : (
        <img src={iconSource(icon)} alt="" draggable={false} width={18} height={18} data-file-icon={icon} />
      )}
      {badge && (
        <span
          data-php-badge={badge}
          className="absolute -bottom-px right-0 grid size-[9px] place-items-center rounded-[3px] bg-violet-600 font-sans text-[7px] font-bold leading-none text-white ring-1 ring-background before:content-[attr(data-php-badge)]"
        />
      )}
    </span>
  );
}

// PHP previews share a small queue so a directory full of files cannot flood the host.
const pending = new Set<() => Promise<void>>();
let active = 0;

function startPhpReads() {
  while (active < 4) {
    const next = pending.values().next().value;
    if (next === undefined) break;
    pending.delete(next);
    active += 1;
    void next().finally(() => {
      active -= 1;
      startPhpReads();
    });
  }
}

export function PhpFileTypeIcon({ name, read }: { name: string; read: () => Promise<string> }) {
  const icon = useRef<HTMLSpanElement>(null);
  const [result, setResult] = useState<{ read: typeof read; kind: PhpKind }>();
  useEffect(() => {
    let cancelled = false;
    const inspect = async () => {
      try {
        const kind = await detectPhpKind(await read(), name);
        if (!cancelled) setResult({ read, kind });
      } catch {
        // A disappearing or unreadable file keeps the generic PHP icon.
      }
    };
    const enqueue = () => {
      pending.add(inspect);
      startPhpReads();
    };

    let observer: IntersectionObserver | undefined;
    if (icon.current && typeof IntersectionObserver !== "undefined") {
      observer = new IntersectionObserver((entries) => {
        if (cancelled || !entries.some((entry) => entry.isIntersecting)) return;
        observer?.disconnect();
        enqueue();
      }, { rootMargin: "100px" });
      observer.observe(icon.current);
    } else {
      enqueue();
    }
    return () => {
      cancelled = true;
      observer?.disconnect();
      pending.delete(inspect);
    };
  }, [name, read]);

  return <FileTypeIcon name={name} phpKind={result?.read === read ? result.kind : undefined} iconRef={icon} />;
}

function LocalPhpIcon({ file }: { file: LocalFileHandle }) {
  const read = useCallback(async () => (await file.getFile()).slice(0, PHP_ICON_READ_BYTES).text(), [file]);
  return <PhpFileTypeIcon name={file.name} read={read} />;
}

export function LocalFileTypeIcon({ file }: { file: LocalFileHandle }) {
  return isPhpFile(file.name) ? <LocalPhpIcon file={file} /> : <FileTypeIcon name={file.name} />;
}
