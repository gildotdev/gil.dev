import { App, PluginSettingTab, Setting } from "obsidian";
import type GilPublisherPlugin from "./main";

export interface PluginSettings {
  destination: "local" | "github";
  repository: string;
  branch: string;
  commitMessage: string;
  targetRepoPath: string;
  publishFolder: string;
  ignoredFolders: string[];
  imageTargetSubpath: string;
  notesTargetSubpath: string;
}

export const DEFAULT_IGNORED_FOLDERS = [
  "Clients",
  "ai-work",
  "daily-notes",
  "codecraft-works",
  "codceraft-works",
];

export const DEFAULT_SETTINGS: PluginSettings = {
  destination: "local",
  repository: "gildotdev/gil.dev",
  branch: "main",
  commitMessage: "docs: publish {title}",
  targetRepoPath: "",
  publishFolder: "",
  ignoredFolders: DEFAULT_IGNORED_FOLDERS,
  imageTargetSubpath: "apps/gil.dev/src/assets",
  notesTargetSubpath: "apps/gil.dev/src/content/notes",
};

export class GilPublisherSettingTab extends PluginSettingTab {
  plugin: GilPublisherPlugin;

  constructor(app: App, plugin: GilPublisherPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    const settings = this.plugin.settings;
    new Setting(containerEl)
      .setName("Publishing destination")
      .setDesc(
        "Applies to publishing and sync. GitHub uses your GitHub CLI login (gh auth login).",
      )
      .addDropdown((menu) =>
        menu
          .addOption("local", "Local folder")
          .addOption("github", "GitHub")
          .setValue(settings.destination)
          .onChange(async (value) => {
            settings.destination = value === "github" ? "github" : "local";
            await this.plugin.saveSettings();
            this.display();
          }),
      );

    if (settings.destination === "github") {
      const fields = [
        ["repository", "GitHub repository", "Owner/repository on github.com"],
        ["branch", "Branch", "Pushing to main deploys gil.dev."],
        [
          "commitMessage",
          "Commit message",
          "Use {title} for the note title or batch size.",
        ],
      ] as const;
      for (const [key, name, description] of fields) {
        new Setting(containerEl)
          .setName(name)
          .setDesc(description)
          .addText((text) =>
            text.setValue(settings[key]).onChange(async (value) => {
              settings[key] = value.trim();
              await this.plugin.saveSettings();
            }),
          );
      }
    } else
      new Setting(containerEl)
        .setName("Astro repo path")
        .setDesc(
          "Absolute path to the root of your Astro site repository (e.g. /Users/you/projects/gil.dev)",
        )
        .addText((text) =>
          text
            .setPlaceholder("/Users/you/projects/gil.dev")
            .setValue(this.plugin.settings.targetRepoPath)
            .onChange(async (value) => {
              this.plugin.settings.targetRepoPath = value.trim();
              await this.plugin.saveSettings();
            }),
        );

    new Setting(containerEl)
      .setName("Publish folder")
      .setDesc(
        "Only publish notes inside this vault folder (e.g. Published). Leave blank to publish all notes.",
      )
      .addText((text) =>
        text
          .setPlaceholder("Published")
          .setValue(this.plugin.settings.publishFolder)
          .onChange(async (value) => {
            this.plugin.settings.publishFolder = value.trim();
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Notes output path")
      .setDesc("Subpath within the repo where notes are written.")
      .addText((text) =>
        text
          .setPlaceholder("apps/gil.dev/src/content/notes")
          .setValue(this.plugin.settings.notesTargetSubpath)
          .onChange(async (value) => {
            this.plugin.settings.notesTargetSubpath = value.trim();
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Images output path")
      .setDesc("Subpath within the repo where images are copied.")
      .addText((text) =>
        text
          .setPlaceholder("apps/gil.dev/src/assets")
          .setValue(this.plugin.settings.imageTargetSubpath)
          .onChange(async (value) => {
            this.plugin.settings.imageTargetSubpath = value.trim();
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Ignored folders")
      .setDesc(
        "Comma-separated vault folder names that recursive publishing must never enter. Matching ignores case and treats spaces, underscores, and hyphens alike.",
      )
      .addText((text) =>
        text
          .setPlaceholder("Clients, ai-work, daily-notes, codecraft-works")
          .setValue(this.plugin.settings.ignoredFolders.join(", "))
          .onChange(async (value) => {
            this.plugin.settings.ignoredFolders = value
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean);
            await this.plugin.saveSettings();
          }),
      );
  }
}
