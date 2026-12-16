import { Modal, Notice, Plugin, Setting, type App, type TFile } from "obsidian";
import {
  DEFAULT_SETTINGS,
  DEFAULT_IGNORED_FOLDERS,
  GilPublisherSettingTab,
  type PluginSettings,
} from "./settings";
import { preparePublication, writeLocal } from "./publisher";
import { syncFromRepo } from "./syncer";
import { openGitHub } from "./github";

function review(
  app: App,
  title: string,
  detail: string,
  paths: string[],
  action: string,
) {
  return new Promise<boolean>((resolve) => {
    const modal = new Modal(app);
    modal.titleEl.setText(title);
    modal.contentEl.createEl("p", { text: detail });
    const list = modal.contentEl.createEl("ul");
    list.style.maxHeight = "35vh";
    list.style.overflow = "auto";
    for (const path of paths) list.createEl("li", { text: path });
    new Setting(modal.contentEl)
      .addButton((b) => b.setButtonText("Cancel").onClick(() => modal.close()))
      .addButton((b) =>
        b
          .setCta()
          .setButtonText(action)
          .onClick(() => {
            resolve(true);
            modal.close();
          }),
      );
    modal.onClose = () => resolve(false);
    modal.open();
  });
}

export default class GilPublisherPlugin extends Plugin {
  settings!: PluginSettings;
  private busy = false;

  async onload() {
    await this.loadSettings();
    this.addSettingTab(new GilPublisherSettingTab(this.app, this));
    this.addCommand({
      id: "publish-all-notes",
      name: "Publish all notes to site",
      callback: () => this.run((settings) => this.publish(settings)),
    });
    const publishCurrent = () => {
      const file = this.app.workspace.getActiveFile();
      if (file?.extension !== "md") {
        new Notice("Open a Markdown note first.");
        return;
      }
      return this.run((settings) => this.publish(settings, file));
    };
    this.addCommand({
      id: "publish-current-note",
      name: "Publish current note to site",
      callback: publishCurrent,
    });
    this.addRibbonIcon("upload", "Publish current note", publishCurrent);
    this.addCommand({
      id: "sync-from-repo",
      name: "Sync notes from repository",
      callback: () =>
        this.run(async (settings) => {
          if (
            settings.destination === "github" &&
            !(await review(
              this.app,
              "Sync from " + settings.repository + " · " + settings.branch,
              "Import notes into " +
                (settings.publishFolder || "the vault root") +
                " and download missing images. Existing notes with older timestamps may be updated.",
              [],
              "Sync to vault",
            ))
          )
            return;
          new Notice("Gil Publisher: Syncing notes…");
          const result = await syncFromRepo(this.app, settings);
          new Notice(
            "Synced " +
              result.synced.length +
              " notes and " +
              result.imagesSynced +
              " images. Skipped " +
              result.skipped.length +
              " notes. Errors: " +
              result.errors.length +
              (result.errors.length ? "\n" + result.errors[0].error : ""),
            9000,
          );
        }),
    });
  }

  private async run(operation: (settings: PluginSettings) => Promise<void>) {
    if (this.busy) {
      new Notice("Gil Publisher is already working.");
      return;
    }
    this.busy = true;
    try {
      await operation({ ...this.settings });
    } catch (err) {
      new Notice("Gil Publisher: " + String(err), 10000);
    } finally {
      this.busy = false;
    }
  }

  private async publish(settings: PluginSettings, current?: TFile) {
    new Notice("Gil Publisher: Preparing notes and attachments…");
    const { files, notes } = await preparePublication(
      this.app,
      settings,
      current,
    );
    if (!notes.size) {
      new Notice(
        "No eligible notes. Check your publish folder and ignored folders.",
      );
      return;
    }
    if (settings.destination === "local") {
      writeLocal(settings.targetRepoPath, files);
      new Notice("Exported " + notes.size + " notes to the local folder.");
      return;
    }
    const github = await openGitHub(settings);
    const changed = github.changes(files);
    if (!changed.size) {
      new Notice("Already up to date on GitHub.");
      return;
    }
    const first = notes.values().next().value!;
    const title = current ? first.title : notes.size + " notes";
    const headline = (settings.commitMessage || DEFAULT_SETTINGS.commitMessage)
      .split("{title}")
      .join(title);
    const target = settings.repository + " · " + settings.branch;
    if (
      !(await review(
        this.app,
        "Publish to " + target + "?",
        headline +
          "\n\nReview all " +
          changed.size +
          " changed files, including linked notes and attachments. Existing files at these paths will be replaced.",
        [...changed.keys()],
        "Commit to GitHub",
      ))
    )
      return;
    const commit = await github.commit(changed, headline);
    if (!commit) return;
    const message = document.createDocumentFragment();
    message.append("Committed " + changed.size + " files to " + target + ". ");
    const link = (text: string, href: string) => {
      const a = document.createElement("a");
      a.textContent = text;
      a.href = href;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      message.append(a);
    };
    link(commit.oid.slice(0, 7), commit.url);
    if (
      settings.repository === "gildotdev/gil.dev" &&
      settings.branch === "main"
    ) {
      message.append(" · Cloudflare deployment pending. ");
      link(
        current ? "Note URL" : "Notes",
        "https://gil.dev/" +
          (current ? encodeURIComponent(first.slug) : "notes") +
          "/",
      );
    }
    new Notice(message, 15000);
  }

  async loadSettings() {
    const saved = (await this.loadData()) as Partial<PluginSettings> | null;
    this.settings = Object.assign({}, DEFAULT_SETTINGS, saved);
    let migrated = false;

    const ignoredFolders = new Set([
      ...(saved?.ignoredFolders ?? []),
      ...DEFAULT_IGNORED_FOLDERS,
    ]);
    if (ignoredFolders.size !== this.settings.ignoredFolders.length) {
      migrated = true;
    }
    this.settings.ignoredFolders = [...ignoredFolders];

    // Migrate the original single-package paths to the monorepo layout.
    if (saved?.notesTargetSubpath === "src/content/notes") {
      this.settings.notesTargetSubpath = DEFAULT_SETTINGS.notesTargetSubpath;
      migrated = true;
    }
    if (saved?.imageTargetSubpath === "src/assets") {
      this.settings.imageTargetSubpath = DEFAULT_SETTINGS.imageTargetSubpath;
      migrated = true;
    }

    if (migrated) {
      await this.saveSettings();
    }
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }
}
