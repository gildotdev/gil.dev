import fs from "fs";
import path from "path";
import type { App, TFile } from "obsidian";
import type { PluginSettings } from "./settings";
import { parseFrontmatter } from "./frontmatter";
import { isImageFile } from "./wikilink";

import { openGitHub, safePath } from "./github";
import { isIgnoredVaultPath } from "./publication-plan";

export interface SyncResult {
  synced: string[];
  skipped: string[];
  errors: Array<{ file: string; error: string }>;
  imagesSynced: number;
  imagesSkipped: number;
}

/**
 * Sync notes from the Astro repo back into the Obsidian vault.
 * GitHub sync requires a newer updated/lastmod than both the vault date and disk edit.
 * Images referenced in the notes are copied to the vault's configured attachment folder
 * and their links are rewritten to Obsidian wikilink syntax (![[image.ext]]).
 */
export async function syncFromRepo(
  app: App,
  settings: PluginSettings,
  onProgress?: (msg: string) => void,
  connect = openGitHub,
): Promise<SyncResult> {
  const result: SyncResult = {
    synced: [],
    skipped: [],
    errors: [],
    imagesSynced: 0,
    imagesSkipped: 0,
  };

  const remote =
    settings.destination === "github" ? await connect(settings) : undefined;
  if (!remote && !settings.targetRepoPath)
    throw new Error("Set the Astro repo path first.");
  const notesDir = path.join(
    settings.targetRepoPath,
    settings.notesTargetSubpath,
  );
  const repoFiles = remote
    ? remote
        .list(settings.notesTargetSubpath)
        .filter((name) => /\.mdx?$/i.test(name))
        .map((rel) => ({ abs: settings.notesTargetSubpath + "/" + rel, rel }))
    : walkMarkdownFiles(notesDir);
  if (remote && !repoFiles.length)
    throw new Error("No Markdown files found in the GitHub notes folder.");
  if (settings.publishFolder) safePath(settings.publishFolder);

  // Ensure vault destination folder exists (creates parent segments as needed)
  await ensureVaultFolder(app, settings.publishFolder);

  // Resolve attachment folder once for the whole sync
  const attachmentFolder = resolveAttachmentFolder(app);
  let attachmentFolderEnsured = false;

  for (const { abs: repoFilePath, rel: relPath } of repoFiles) {
    // relPath uses the OS separator — normalise to forward slashes for vault paths
    const vaultRelPath = settings.publishFolder
      ? `${settings.publishFolder}/${relPath.split(path.sep).join("/")}`
      : relPath.split(path.sep).join("/");

    if (isIgnoredVaultPath(vaultRelPath, settings.ignoredFolders)) {
      result.skipped.push(relPath);
      continue;
    }
    let repoContent: string;
    try {
      const bytes = remote
        ? await remote.read(repoFilePath)
        : fs.readFileSync(repoFilePath);
      if (!bytes) throw new Error("Missing note: " + relPath);
      repoContent = bytes.toString("utf8");
    } catch (err) {
      result.errors.push({ file: relPath, error: String(err) });
      continue;
    }

    const repoFm = parseFrontmatter(repoContent);
    const repoLastmod = timestamp(repoFm);

    const vaultFile = app.vault.getAbstractFileByPath(vaultRelPath);

    let original: string | undefined;
    if (vaultFile) {
      // File exists in vault — check if repo is newer
      const vaultContent = await app.vault.read(vaultFile as TFile);
      original = vaultContent;
      const vaultFm = parseFrontmatter(vaultContent);
      const vaultLastmod = timestamp(vaultFm);

      const hasLocalEdits =
        remote &&
        (!vaultLastmod ||
          !repoLastmod ||
          Date.parse(repoLastmod) <= (vaultFile as TFile).stat.mtime);
      if (hasLocalEdits || !shouldOverwrite(repoLastmod, vaultLastmod)) {
        onProgress?.(`Skipping ${relPath} (vault is same or newer)`);
        result.skipped.push(relPath);
        continue;
      }
    }

    // Copy referenced images
    const imageNames = extractImageNames(repoContent);
    if (imageNames.length > 0) {
      if (!attachmentFolderEnsured) {
        await ensureVaultFolder(app, attachmentFolder);
        attachmentFolderEnsured = true;
      }

      for (const imageName of imageNames) {
        const repoImgPath = path.join(
          settings.targetRepoPath,
          settings.imageTargetSubpath,
          imageName,
        );

        if (!remote && !fs.existsSync(repoImgPath)) {
          result.imagesSkipped++;
          continue;
        }

        const attachmentPath = attachmentFolder
          ? `${attachmentFolder}/${imageName}`
          : imageName;

        if (app.vault.getAbstractFileByPath(attachmentPath)) {
          result.imagesSkipped++;
          continue;
        }

        try {
          const imgBuffer = remote
            ? await remote.read(settings.imageTargetSubpath + "/" + imageName)
            : fs.readFileSync(repoImgPath);
          if (!imgBuffer) {
            result.imagesSkipped++;
            continue;
          }
          await app.vault.createBinary(
            attachmentPath,
            Uint8Array.from(imgBuffer).buffer,
          );
          result.imagesSynced++;
        } catch (err) {
          result.errors.push({ file: imageName, error: String(err) });
        }
      }
    }

    // Rewrite image links to Obsidian wikilink syntax before writing to vault
    const vaultContent = rewriteImageLinks(repoContent);

    // Ensure any intermediate subdirectory exists in the vault
    const parentFolder = vaultRelPath.includes("/")
      ? vaultRelPath.slice(0, vaultRelPath.lastIndexOf("/"))
      : "";
    await ensureVaultFolder(app, parentFolder);

    // Write the note to the vault
    try {
      if (vaultFile) {
        await app.vault.process(vaultFile as TFile, (current) => {
          if (current !== original)
            throw new Error("Vault file changed during sync.");
          return vaultContent;
        });
      } else {
        await app.vault.create(vaultRelPath, vaultContent);
      }
      onProgress?.(`Synced ${relPath}`);
      result.synced.push(relPath);
    } catch (err) {
      result.errors.push({ file: relPath, error: String(err) });
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Recursively walk a directory and return all .md/.mdx files as
 * { abs: absolute path, rel: path relative to the root dir }.
 */
function walkMarkdownFiles(
  dir: string,
  base = dir,
): Array<{ abs: string; rel: string }> {
  const results: Array<{ abs: string; rel: string }> = [];

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkMarkdownFiles(abs, base));
    } else if (
      entry.isFile() &&
      (entry.name.endsWith(".md") || entry.name.endsWith(".mdx"))
    ) {
      results.push({ abs, rel: path.relative(base, abs) });
    }
  }

  return results;
}

/**
 * Rewrite markdown image links to Obsidian wikilink syntax.
 * ![alt](../../assets/image.png) → ![[image.png]]
 */
function rewriteImageLinks(content: string): string {
  return content.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (match, _alt, src) => {
    const name = path.basename(src);
    if (!/^(?:[a-z]+:|\/\/)/i.test(src) && isImageFile(name)) {
      return `![[${name}]]`;
    }
    return match;
  });
}

function timestamp(fm: Record<string, unknown>) {
  const value = fm.updated ?? fm.lastmod;
  return typeof value === "string" ? value : undefined;
}

function shouldOverwrite(
  repoLastmod: string | undefined,
  vaultLastmod: string | undefined,
): boolean {
  if (!repoLastmod) return false; // can't determine repo age — skip
  if (!vaultLastmod) return true; // vault has no date — repo wins

  const repoMs = Date.parse(repoLastmod);
  const vaultMs = Date.parse(vaultLastmod);

  if (isNaN(repoMs) || isNaN(vaultMs)) return false; // unparseable — skip

  return repoMs > vaultMs; // overwrite only if repo is strictly newer
}

function resolveAttachmentFolder(app: App): string {
  const configured = (
    app.vault as unknown as { getConfig: (k: string) => unknown }
  ).getConfig("attachmentFolderPath") as string | undefined;

  if (!configured || configured === "/" || configured === "") return "";

  // "./" prefix means relative to current note — treat as vault root for batch ops
  if (configured.startsWith("./")) return configured.slice(2);

  return configured;
}

function extractImageNames(content: string): string[] {
  const IMAGE_LINK_REGEX = /!\[[^\]]*\]\(([^)]+)\)/g;
  const seen = new Set<string>();
  let match: RegExpExecArray | null;

  while ((match = IMAGE_LINK_REGEX.exec(content)) !== null) {
    if (/^(?:[a-z]+:|\/\/)/i.test(match[1])) continue;
    const name = path.basename(match[1]);
    if (isImageFile(name) && !seen.has(name)) {
      seen.add(name);
    }
  }

  return Array.from(seen);
}

/**
 * Ensure a vault folder and all its parent segments exist.
 * Creates each path component in order so nested paths work correctly.
 */
async function ensureVaultFolder(app: App, folderPath: string): Promise<void> {
  if (!folderPath) return;

  const parts = folderPath.split("/").filter(Boolean);
  let current = "";

  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    if (!app.vault.getAbstractFileByPath(current)) {
      await app.vault.createFolder(current);
    }
  }
}
