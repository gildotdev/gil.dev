import { execFile } from "child_process";
import { createHash } from "crypto";
import { existsSync } from "fs";
import type { PluginSettings } from "./settings";

type Target = Pick<PluginSettings, "repository" | "branch">;
type Api = (endpoint: string, body?: unknown) => Promise<unknown>;
type Entry = { path: string; type: string; mode: string; sha: string };
export type Batch = Map<string, Buffer>;

export function safePath(value: string): string {
  if (
    /[\\\x00-\x1f]/.test(value) ||
    value.split("/").some((part) => !part.trim() || part.startsWith("."))
  ) {
    throw new Error("Invalid relative path: " + value);
  }
  return value;
}

export function addFile(files: Batch, path: string, content: Buffer) {
  safePath(path);
  const previous = files.get(path);
  if (previous && !previous.equals(content)) {
    throw new Error("Different files have the same output path: " + path);
  }
  files.set(path, content);
}

function blobId(bytes: Buffer) {
  return createHash("sha1")
    .update("blob " + bytes.length + "\0")
    .update(bytes)
    .digest("hex");
}

// Obsidian launched from Finder often lacks Homebrew's PATH. Never invoke a shell
// or put vault content, access tokens or commit messages on the command line.
export const ghApi: Api = (endpoint, body) =>
  new Promise((resolve, reject) => {
    const gh =
      ["/opt/homebrew/bin/gh", "/usr/local/bin/gh", "/usr/bin/gh"].find((p) =>
        existsSync(p),
      ) ?? "gh";
    const args = ["api", "--hostname", "github.com", endpoint];
    if (body) args.push("--input", "-");
    const child = execFile(
      gh,
      args,
      {
        encoding: "utf8",
        timeout: 120000,
        maxBuffer: 128 * 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_DEBUG: "" },
      },
      (err, stdout, stderr) => {
        if (err) {
          const code = String(err.code);
          const hint =
            code === "ENOENT"
              ? "Install GitHub CLI (gh)."
              : /expectedHeadOid|expected .* to point|head.*changed|not the head/i.test(
                    stderr + stdout,
                  )
                ? "The branch changed. Review GitHub before retrying."
                : /401|auth login|not logged/i.test(stderr)
                  ? "Run gh auth login for github.com."
                  : /403|404|permission/i.test(stderr)
                    ? "Check the repository, branch and GitHub CLI permissions."
                    : "Check gh auth status and connectivity. Verify the branch before retrying.";
          reject(new Error("GitHub request failed. " + hint));
          return;
        }
        try {
          resolve(JSON.parse(stdout));
        } catch {
          reject(new Error("GitHub CLI returned an invalid response."));
        }
      },
    );
    child.stdin?.on("error", (err) => {
      if ((err as NodeJS.ErrnoException).code !== "EPIPE") reject(err);
    });
    child.stdin?.end(body ? JSON.stringify(body) : undefined);
  });

const mutation =
  "mutation($input:CreateCommitOnBranchInput!){createCommitOnBranch(input:$input){commit{oid url}}}";

export async function openGitHub(target: Target, api: Api = ghApi) {
  const { repository, branch } = target;
  if (!/^[\w-]+\/[\w.-]+$/.test(repository) || !/^[\w./-]+$/.test(branch)) {
    throw new Error("Check the GitHub repository and branch in settings.");
  }
  safePath(repository);
  safePath(branch);
  const repo = "repos/" + repository;
  const ref = (await api(repo + "/git/ref/heads/" + branch)) as {
    object: { sha: string };
  };
  const head = ref.object.sha;
  const tree = (await api(repo + "/git/trees/" + head + "?recursive=1")) as {
    tree: Entry[];
    truncated: boolean;
  };
  if (tree.truncated || !Array.isArray(tree.tree))
    throw new Error("Incomplete GitHub tree. Stopping.");
  const entries = new Map(tree.tree.map((e) => [e.path, e]));

  function changes(files: Batch) {
    const changed: Batch = new Map();
    for (const [path, bytes] of files) {
      const old = entries.get(safePath(path));
      if (old && old.mode !== "100644")
        throw new Error("Cannot replace special file: " + path);
      if (old?.sha !== blobId(bytes)) changed.set(path, bytes);
    }
    return changed;
  }

  return {
    head,
    changes,
    list(folder: string) {
      const prefix = safePath(folder) + "/";
      return tree.tree
        .filter((e) => e.mode === "100644" && e.path.startsWith(prefix))
        .map((e) => safePath(e.path.slice(prefix.length)));
    },
    async read(path: string) {
      const entry = entries.get(safePath(path));
      if (entry?.mode !== "100644") return undefined;
      const blob = (await api(repo + "/git/blobs/" + entry.sha)) as {
        content: string;
        encoding: string;
      };
      if (blob.encoding !== "base64")
        throw new Error("Unsupported file encoding: " + path);
      const bytes = Buffer.from(blob.content, "base64");
      if (blobId(bytes) !== entry.sha)
        throw new Error("Incomplete download: " + path);
      return bytes;
    },
    async commit(files: Batch, headline: string) {
      const changed = changes(files);
      if (!changed.size) return;
      const input = {
        branch: { repositoryNameWithOwner: repository, branchName: branch },
        expectedHeadOid: head,
        message: { headline: headline.replace(/[\r\n]+/g, " ").trim() },
        fileChanges: {
          additions: Array.from(changed, ([path, bytes]) => ({
            path,
            contents: bytes.toString("base64"),
          })),
        },
      };
      const response = (await api("graphql", {
        query: mutation,
        variables: { input },
      })) as {
        data?: {
          createCommitOnBranch?: { commit?: { oid: string; url: string } };
        };
      };
      const commit = response.data?.createCommitOnBranch?.commit;
      if (!commit?.oid)
        throw new Error("Commit unconfirmed. Check GitHub before retrying.");
      return commit;
    },
  };
}
