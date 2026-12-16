import fs from "fs";
import path from "path";
import slugify from "slugify";
import type { App, TFile } from "obsidian";
import type { PluginSettings } from "./settings";
import {
  parseFrontmatter,
  stripFrontmatter,
  serializeFrontmatter,
  normalizeFrontmatter,
} from "./frontmatter";
import {
  extractReferencedNotes,
  transformMarkdownImages,
  transformWikilinks,
  isImageFile,
  type ReferencedAttachment,
  type SlugMap,
} from "./wikilink";
import {
  buildRecursivePublicationPaths,
  isIgnoredVaultPath,
} from "./publication-plan";
import {
  normalizeReferenceNote,
  transformYoutubeEmbeds,
} from "./reference-note";

import { addFile, safePath, type Batch } from "./github";

/**
 * Build a SlugMap by scanning all markdown files in the vault.
 * Each file contributes two keys: its filename stem and its frontmatter title.
 */
export function buildSlugMap(app: App, ignoredFolders: string[]): SlugMap {
  const map: SlugMap = new Map();
  const files = app.vault.getMarkdownFiles();

  for (const file of files) {
    if (isIgnoredVaultPath(file.path, ignoredFolders)) continue;

    const stem = path.basename(file.path, path.extname(file.path));
    const slug = frontmatterSlugOrDerived(app, file);
    const entry = { slug, sourcePath: file.path };
    const normalizedPath = file.path.replace(/\\/g, "/");
    const pathWithoutExtension = normalizedPath.replace(/\.mdx?$/i, "");

    // Register path-qualified targets before the shorter aliases so links such
    // as [[clippings/example]] resolve even when filenames repeat elsewhere.
    map.set(normalizedPath, entry);
    map.set(pathWithoutExtension, entry);

    // Register by stem
    if (!map.has(stem)) map.set(stem, entry);

    // Also register by title if different
    const title = frontmatterTitle(app, file);
    if (title && title.toLowerCase() !== stem.toLowerCase()) {
      if (!map.has(title)) map.set(title, entry);
    }
  }

  return map;
}

/** Prepare the entire publication before writing any files. */
export async function preparePublication(
  app: App,
  settings: PluginSettings,
  current?: TFile,
) {
  const slugMap = buildSlugMap(app, settings.ignoredFolders);
  const roots = (current ? [current] : app.vault.getMarkdownFiles()).filter(
    (file) =>
      !isIgnoredVaultPath(file.path, settings.ignoredFolders) &&
      (current || isInPublishFolder(file.path, settings.publishFolder)),
  );
  const publication = await buildPublicationSet(app, roots, slugMap);
  const files: Batch = new Map();
  const notes = new Map<string, { slug: string; title: string }>();
  for (const file of publication.files) {
    const note = await renderFile(
      app,
      file,
      settings,
      slugMap,
      files,
      publication.paths,
    );
    if (notes.has(note.path))
      throw new Error("Duplicate note filename: " + note.path);
    notes.set(note.path, note);
  }
  return { files, notes };
}

export function writeLocal(root: string, files: Batch) {
  if (!root) throw new Error("Set the Astro repo path first.");
  for (const [name, bytes] of files) {
    const dest = path.join(root, safePath(name));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, bytes);
  }
}

async function renderFile(
  app: App,
  file: TFile,
  settings: PluginSettings,
  slugMap: SlugMap,
  files: Batch,
  publishedPaths: Set<string>,
) {
  const raw = await app.vault.read(file);
  const stat = await app.vault.adapter.stat(file.path);

  // Parse and normalize frontmatter
  const existingFm = parseFrontmatter(raw);
  const normalizedFm = normalizeFrontmatter(
    existingFm,
    file.name,
    stat?.ctime ?? Date.now(),
    stat?.mtime ?? Date.now(),
    file.path,
  );

  // Strip old frontmatter and transform wikilinks
  const body = stripFrontmatter(raw);
  const imageAssetsSubpath = buildImageRelativePath(settings);
  const markdownImageResult = transformMarkdownImages(
    body,
    imageAssetsSubpath,
    slugifyFilename,
  );
  const wikilinkResult = transformWikilinks(
    markdownImageResult.transformed,
    slugMap,
    imageAssetsSubpath,
    publishedPaths,
    slugifyFilename,
  );
  const referencedAttachments = [
    ...wikilinkResult.referencedAttachments,
    ...markdownImageResult.referencedAttachments,
  ];
  const bodyWithYoutubeEmbeds = transformYoutubeEmbeds(
    wikilinkResult.transformed,
    normalizedFm.title,
  );
  const normalizedReference = normalizeReferenceNote(
    normalizedFm,
    bodyWithYoutubeEmbeds,
  );

  for (const attachment of referencedAttachments) {
    const data = await readAttachment(
      app,
      attachment,
      file.path,
      settings.ignoredFolders,
    );
    addFile(
      files,
      settings.imageTargetSubpath + "/" + attachment.destName,
      data,
    );
  }

  const outputPath =
    settings.notesTargetSubpath + "/" + slugifyFilename(file.name);
  const outputContent =
    serializeFrontmatter(normalizedReference.frontmatter) +
    "\n\n" +
    normalizedReference.body;
  addFile(files, outputPath, Buffer.from(outputContent));
  return {
    path: outputPath,
    title: normalizedFm.title,
    slug: normalizedFm.slug,
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Returns true if the file should be published based on the publishFolder setting.
 * If publishFolder is empty, all files qualify.
 * Otherwise, the file must live directly inside (or nested under) publishFolder.
 */
function isInPublishFolder(filePath: string, publishFolder: string): boolean {
  if (!publishFolder) return true;
  const prefix = publishFolder.endsWith("/")
    ? publishFolder
    : publishFolder + "/";
  return filePath.startsWith(prefix);
}

function frontmatterSlugOrDerived(app: App, file: TFile): string {
  const cache = app.metadataCache.getFileCache(file);
  const fm = cache?.frontmatter ?? {};
  if (typeof fm.slug === "string" && fm.slug) return fm.slug;
  const stem = path.basename(file.path, path.extname(file.path));
  const withoutDate = stem.replace(/^\d{4}-\d{2}-\d{2}-/, "");
  const slug = slugify(withoutDate, { lower: true, strict: true, trim: true });
  return slug.slice(0, 64).replace(/-+$/, "");
}

function frontmatterTitle(app: App, file: TFile): string | null {
  const cache = app.metadataCache.getFileCache(file);
  const fm = cache?.frontmatter ?? {};
  return typeof fm.title === "string" ? fm.title : null;
}

async function readAttachment(
  app: App,
  attachment: ReferencedAttachment,
  sourcePath: string,
  ignoredFolders: string[],
): Promise<Buffer> {
  // Prefer Obsidian's own resolver so relative links and duplicate filenames
  // resolve the same way they do inside the source note.
  const { vaultPath } = attachment;
  const vaultFiles = app.vault.getFiles();
  const resolved = app.metadataCache.getFirstLinkpathDest(
    vaultPath,
    sourcePath,
  );
  const match =
    resolved ??
    vaultFiles.find(
      (candidate) =>
        candidate.path === vaultPath ||
        candidate.name === path.basename(vaultPath) ||
        (isImageFile(candidate.name) && candidate.name === vaultPath),
    );
  if (!match) {
    throw new Error(`Referenced attachment not found: ${vaultPath}`);
  }

  if (isIgnoredVaultPath(match.path, ignoredFolders)) {
    throw new Error("Attachment is in an ignored folder: " + match.path);
  }
  return Buffer.from(await app.vault.readBinary(match));
}

async function buildPublicationSet(
  app: App,
  roots: TFile[],
  slugMap: SlugMap,
): Promise<{ files: TFile[]; paths: Set<string> }> {
  const markdownByPath = new Map(
    app.vault.getMarkdownFiles().map((file) => [file.path, file]),
  );
  const uniqueRootPaths = [...new Set(roots.map((file) => file.path))];
  const plannedPaths = await buildRecursivePublicationPaths(
    uniqueRootPaths,
    async (filePath) => {
      const file = markdownByPath.get(filePath);
      if (!file) return [];

      const raw = await app.vault.read(file);
      return extractReferencedNotes(stripFrontmatter(raw), slugMap).map(
        (reference) => reference.sourcePath,
      );
    },
  );
  const files = plannedPaths
    .map((filePath) => markdownByPath.get(filePath))
    .filter((file): file is TFile => file !== undefined);
  const paths = new Set(files.map((file) => file.path));

  return { files, paths };
}

/**
 * Slugify a filename, preserving the extension.
 * e.g. "My Note (Draft).md" → "my-note-draft.md"
 *      "Screenshot 2026-02-26 at 12.38.01 PM.png" → "screenshot-2026-02-26-at-12-38-01-pm.png"
 */
function slugifyFilename(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  const stem = path.basename(filename, path.extname(filename));
  const slugged = slugify(stem, { lower: true, strict: true, trim: true });
  return slugged + ext;
}

/**
 * Build the relative path string from a note (in notesTargetSubpath)
 * up to the images directory (imageTargetSubpath).
 *
 * Example:
 *   notes: apps/gil.dev/src/content/notes   → ../../assets
 *   images: apps/gil.dev/src/assets
 */
function buildImageRelativePath(settings: PluginSettings): string {
  return path.posix.relative(
    settings.notesTargetSubpath,
    settings.imageTargetSubpath,
  );
}
