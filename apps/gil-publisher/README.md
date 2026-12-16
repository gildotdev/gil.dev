# Gil Publisher

Use **Gil Publisher → Publishing destination → GitHub** in Obsidian on desktop to publish without a checkout. Local folder mode remains available and uses the saved Astro repo path.

## Set up GitHub

1. Install [GitHub CLI](https://cli.github.com/) and run `gh auth login --hostname github.com`. Check the active account with `gh auth status`. It needs write access to the target branch. Gil Publisher uses the CLI session and stores no GitHub token.
2. Choose the repository and branch in plugin settings. The defaults are `gildotdev/gil.dev` and `main`. The notes and image paths are relative to the repository root.
3. Select the upload ribbon icon or **Publish current note to site**. Check the destination and every changed path, including linked notes and attachments, before choosing **Commit to GitHub**. Cancel to leave the branch untouched.

**Publish all notes to site** starts from the publish folder. A blank folder includes the entire vault except ignored folders. Linked notes can come from outside the publish folder. Keep private folders in the ignore list. Any file committed to a public repository is public, even if Astro hides it as a draft.

Each publication creates at most one commit. The default message is `docs: publish {title}`. Unchanged files are skipped and removing a link does not delete a file on GitHub. A changed file replaces the full GitHub copy at that path. Review remote edits first. If the branch changes during review, the commit fails instead of retrying. If a connection drops, check the branch before trying again. Split very large uploads into smaller publications if GitHub rejects the request.

A commit to the default branch starts the gil.dev Cloudflare build. Follow the commit link to check the build before expecting the note URL to work.

## Sync back to Obsidian

**Sync notes from repository** reads a snapshot of the selected branch, including missing local images. It imports published filenames under the publish folder, so an original note elsewhere or with another name can have a separate imported copy. The imported Markdown is the published representation. It cannot reconstruct all original Obsidian links. GitHub mode skips existing notes unless the repository timestamp is newer than both the vault timestamp and the local edit time. Existing images are never replaced.
