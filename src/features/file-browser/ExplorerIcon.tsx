import type { TreeEntry } from './types';
import './explorer-icons.css';

// Nerd Fonts v3.5.1, from glyphnames.json. Keep the bundled subset in sync with these escapes.
const icons = new Map<string, { glyph: string; color: string }>();

function register(glyph: string, color: string, names: string) {
  const icon = { glyph, color };
  for (const name of names.split(' ')) icons.set(name, icon);
}

register('\ue8ca', 'text-info', '.ts .mts .cts tsconfig.json');
register('\ue781', 'text-operator-text', '.js .mjs .cjs jsconfig.json');
register('\ue7ba', 'text-chart-3', '.tsx .jsx');
register('\ue8dc', 'text-green', '.vue');
register('\ue8b7', 'text-red-text', '.svelte');
register('\ue735', 'text-purple', '.astro');
register('\ue736', 'text-operator-text', '.html .htm');
register('\ue749', 'text-info', '.css .less');
register('\ue74b', 'text-purple', '.sass .scss');
register('\ue7f4', 'text-purple', '.graphql .gql');
register('\ue73c', 'text-info', '.py .pyi .pyw pyproject.toml requirements.txt');
register('\ue80f', 'text-operator-text', '.ipynb');
register('\ue739', 'text-red-text', '.rb gemfile rakefile');
register('\ue769', 'text-info', '.pl .pm');
register('\ue73d', 'text-purple', '.php');
register('\ue738', 'text-red-text', '.java .jar');
register('\ue81b', 'text-purple', '.kt .kts');
register('\ue755', 'text-operator-text', '.swift');
register('\ue771', 'text-info', '.c .h');
register('\ue7a3', 'text-info', '.cc .cpp .cxx .hpp .hxx .hh');
register('\ue7b2', 'text-purple', '.cs .csproj');
register('\ue724', 'text-chart-3', '.go go.mod go.sum');
register('\ue7a8', 'text-operator-text', '.rs cargo.toml cargo.lock');
register('\ue826', 'text-info', '.lua');
register('\ue798', 'text-chart-3', '.dart');
register('\ue881', 'text-info', '.r .rmd');
register('\ue86c', 'text-info', '.ps1 .psm1');
register('\uf489', 'text-green', '.sh .bash .zsh .fish .bat .cmd .bashrc .bash_profile .zshrc .zprofile .profile');

register('\ue80b', 'text-operator-text', '.json .jsonc .json5 .jsonl .ndjson');
register('\ue8eb', 'text-red-text', '.yaml .yml');
register('\ue8ea', 'text-operator-text', '.xml .xsl .plist');
register('\uf472', 'text-info', '.sql .db .sqlite .sqlite3');
register('\uf525', 'text-green', '.csv .tsv .xls .xlsx .ods');
register('\uf48a', 'text-info', '.md .markdown .mdx');
register('\ue64e', 'text-muted-foreground', '.txt .rtf .doc .docx .odt');
register('\ue67d', 'text-red-text', '.pdf');
register('\uf4e5', 'text-purple', '.jpg .jpeg .png .gif .svg .webp .avif .ico .bmp .tif .tiff .heic .psd');
register('\uf52c', 'text-purple', '.mp4 .m4v .mov .webm .ogv .mkv .avi');
register('\uf485', 'text-chart-3', '.mp3 .m4a .aac .wav .flac .ogg .oga .opus .weba');
register('\uf528', 'text-purple', '.woff .woff2 .otf .ttf .eot');
register('\uf410', 'text-operator-text', '.zip .gz .tgz .bz2 .tar .xz .zst .7z .rar');
register('\uf4ed', 'text-muted-foreground', '.log');
register('\uf4d2', 'text-green', '.diff .patch');
register('\uf456', 'text-muted-foreground', '.lock .lockb');
register('\uf425', 'text-muted-foreground', 'makefile gnumakefile cmakelists.txt .mk .cmake');
register('\ue702', 'text-operator-text', '.gitignore .gitmodules .gitattributes .gitconfig .gitkeep');
register('\ue7b0', 'text-info', 'dockerfile .dockerfile .dockerignore compose.yml compose.yaml docker-compose.yml docker-compose.yaml');
register('\uf43d', 'text-operator-text', '.env .pem .key .crt .p12');
register('\uf405', 'text-info', 'readme');
register('\uf495', 'text-operator-text', 'license licence copying');
register('\ue719', 'text-green', 'package.json .nvmrc');
register('\ue71e', 'text-red-text', 'package-lock.json .npmrc .npmignore');
register('\ue865', 'text-operator-text', 'pnpm-lock.yaml pnpm-workspace.yaml');
register('\ue8ec', 'text-info', 'yarn.lock .yarnrc.yml');
register('\ue76f', 'text-foreground', 'bun.lock bun.lockb bunfig.toml');
register('\ue7d2', 'text-purple', '.eslintrc .eslintrc.json eslint.config.js eslint.config.mjs eslint.config.ts');
register('\ue8d7', 'text-purple', 'vite.config.ts vite.config.js vite.config.mts vite.config.mjs');

const config = { glyph: '\uf423', color: 'text-muted-foreground' };
const binary = { glyph: '\uf471', color: 'text-muted-foreground' };
const file = { glyph: '\uf4a5', color: 'text-muted-foreground' };
const closedFolder = { glyph: '\uf4d3', color: 'text-info' };
const openFolder = { glyph: '\uf4d4', color: 'text-info' };

function iconFor(entry: TreeEntry, expanded: boolean) {
  if (entry.type === 'directory') return expanded ? openFolder : closedFolder;
  const name = entry.name.toLowerCase();
  // README.md, .env.production.local and Dockerfile.dev retain the icon of their base name.
  const base = /^(?:readme|licen[cs]e|copying|\.env|dockerfile)(?=\.)/.exec(name);
  const exact = icons.get(base ? base[0] : name);
  if (exact) return exact;
  const dot = name.lastIndexOf('.');
  if (dot > 0) {
    const extension = icons.get(name.slice(dot));
    if (extension) return extension;
  }
  if (entry.binary) return binary;
  if (name.startsWith('.') || /\.(?:toml|ini|conf|config|cfg|properties)$/.test(name)) return config;
  return file;
}

export function ExplorerIcon({ entry, expanded = false }: { entry: TreeEntry; expanded?: boolean }) {
  const { glyph, color } = iconFor(entry, expanded);
  return <span aria-hidden="true" className={`explorer-icon ${color}`} data-glyph={glyph} />;
}
