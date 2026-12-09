import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { components } from "./schema/contract.js";
import type { Repo } from "./compat";
import { githubClient } from "./github";

export type ChangedFiles = components["schemas"]["ChangedFiles"];
type ChangedFile = components["schemas"]["ChangedFile"];
type ChangedFileStatus = components["schemas"]["ChangedFileStatus"];

export const MAX_CHANGED_FILES = 200;
const API_PAGE_SIZE = 100;
const API_TIMEOUT_MS = 10_000;
const GIT_TIMEOUT_MS = 30_000;

export interface PullRequestDiff {
  number: number;
  baseSha: string;
  headSha: string;
  changedFiles?: number;
  additions?: number;
  deletions?: number;
}

/** A `base...head` range, compared through the merge base as GitHub does. */
export interface CommitRange {
  baseSha: string;
  headSha: string;
}

export type ChangedFilesSource = "checkout" | "api";

export interface ResolvedChangedFiles {
  changedFiles: ChangedFiles;
  source: ChangedFilesSource;
}

const GIT_STATUS: Readonly<Record<string, ChangedFileStatus>> = {
  A: "added",
  M: "modified",
  D: "removed",
  R: "renamed",
  C: "copied",
  T: "modified",
};

const fields = (raw: string): string[] => {
  const parts = raw.split("\0");
  return parts.at(-1) === "" ? parts.slice(0, -1) : parts;
};

const lineCount = (raw: string | undefined): number => {
  if (raw === "-") {
    return 0;
  }
  const count = Number(raw);
  if (!Number.isInteger(count) || count < 0) {
    throw new Error(`unreadable line count ${String(raw)}`);
  }
  return count;
};

// Throws rather than drop an entry: a short list reads as "these did not change".
export const parseGitDiff = (
  status: string,
  numstat: string,
  base: string,
): ChangedFiles => {
  const counts = new Map<string, { additions: number; deletions: number }>();
  const numstatFields = fields(numstat);
  for (let i = 0; i < numstatFields.length; ) {
    const [added, deleted, ...rest] = (numstatFields[i] ?? "").split("\t");
    const lines = {
      additions: lineCount(added),
      deletions: lineCount(deleted),
    };
    const path = rest.join("\t");
    if (path === "") {
      counts.set(numstatFields[i + 2] ?? "", lines);
      i += 3;
    } else {
      counts.set(path, lines);
      i += 1;
    }
  }

  const files: ChangedFile[] = [];
  const statusFields = fields(status);
  for (let i = 0; i < statusFields.length; ) {
    const code = (statusFields[i] ?? "").slice(0, 1);
    const moved = code === "R" || code === "C";
    const path = statusFields[i + (moved ? 2 : 1)] ?? "";
    const mapped = GIT_STATUS[code];
    const lines = counts.get(path);
    if (mapped === undefined || lines === undefined) {
      throw new Error(`cannot read the diff entry for ${path}`);
    }
    files.push({
      path,
      ...(moved ? { previousPath: statusFields[i + 1] ?? "" } : {}),
      status: mapped,
      ...lines,
    });
    i += moved ? 3 : 2;
  }
  if (files.length !== counts.size) {
    throw new Error("the name-status and numstat listings disagree");
  }

  const sorted = files.toSorted((a, b) =>
    a.path < b.path ? -1 : Number(a.path > b.path),
  );
  return {
    base,
    totalFiles: sorted.length,
    totalAdditions: sorted.reduce((sum, file) => sum + file.additions, 0),
    totalDeletions: sorted.reduce((sum, file) => sum + file.deletions, 0),
    files: sorted.slice(0, MAX_CHANGED_FILES),
  };
};

const execFileAsync = promisify(execFile);

const CONTRACT_STATUSES: ReadonlySet<string> = new Set<ChangedFileStatus>([
  "added",
  "modified",
  "removed",
  "renamed",
  "copied",
  "changed",
  "unchanged",
]);

// Not simple-git: its diffSummary returns quoted paths and `old => new` renames,
// and never status and line counts together. `-z` output needs no unquoting.
const git = async (cwd: string, args: readonly string[]): Promise<string> =>
  (
    await execFileAsync("git", [...args], {
      cwd,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      timeout: GIT_TIMEOUT_MS,
    })
  ).stdout;

export const fromCheckout = async (
  { baseSha, headSha }: CommitRange,
  cwd: string,
): Promise<ChangedFiles | undefined> => {
  try {
    await git(cwd, ["merge-base", baseSha, headSha]);
    const range = `${baseSha}...${headSha}`;
    const flags = ["diff", "-z", "-M", "--no-ext-diff", "--no-textconv"];
    const [status, numstat] = await Promise.all([
      git(cwd, [...flags, "--name-status", range]),
      git(cwd, [...flags, "--numstat", range]),
    ]);
    return parseGitDiff(status, numstat, baseSha);
  } catch {
    return undefined;
  }
};

// One page: the contract needs every file up to the cap, so bigger PRs go to the server.
export const fromApi = async (
  pr: PullRequestDiff,
  repo: Repo,
  githubToken: string,
): Promise<ChangedFiles | undefined> => {
  const { changedFiles: totalFiles, additions, deletions } = pr;
  if (
    githubToken === "" ||
    totalFiles === undefined ||
    additions === undefined ||
    deletions === undefined ||
    totalFiles > API_PAGE_SIZE
  ) {
    return undefined;
  }
  try {
    const octokit = githubClient(githubToken);
    const { data: files } = await octokit.rest.pulls.listFiles({
      owner: repo.owner,
      repo: repo.name,
      pull_number: pr.number,
      per_page: API_PAGE_SIZE,
      request: { signal: AbortSignal.timeout(API_TIMEOUT_MS) },
    });
    if (
      files.length !== totalFiles ||
      files.some((file) => !CONTRACT_STATUSES.has(file.status))
    ) {
      return undefined;
    }
    return {
      base: pr.baseSha,
      totalFiles,
      totalAdditions: additions,
      totalDeletions: deletions,
      files: files.map((file) => ({
        path: file.filename,
        ...(file.previous_filename === undefined
          ? {}
          : { previousPath: file.previous_filename }),
        status: file.status,
        additions: file.additions,
        deletions: file.deletions,
      })),
    };
  } catch {
    return undefined;
  }
};

/** What the compare API resolved `base` to, and the files when it listed them all. */
export interface ComparedRange {
  baseSha: string;
  changedFiles?: ChangedFiles;
}

// GitHub's compare lists at most this many files, so a full page cannot say
// how many more there were.
const COMPARE_FILE_CAP = 300;

/**
 * `base...head` through the compare API. `base` may be a branch name, which
 * GitHub resolves to the commit it reports. `per_page` pages the commits only;
 * the first page carries every file.
 */
export const fromCompare = async ({
  base,
  headSha,
  repo,
  githubToken,
}: {
  base: string;
  headSha: string;
  repo: Repo;
  githubToken: string;
}): Promise<ComparedRange | undefined> => {
  if (githubToken === "") {
    return undefined;
  }
  try {
    const octokit = githubClient(githubToken);
    const { data } = await octokit.rest.repos.compareCommits({
      owner: repo.owner,
      repo: repo.name,
      base,
      head: headSha,
      per_page: 1,
      request: { signal: AbortSignal.timeout(API_TIMEOUT_MS) },
    });
    const baseSha = data.base_commit.sha;
    const files = data.files ?? [];
    if (
      files.length >= COMPARE_FILE_CAP ||
      files.some((file) => !CONTRACT_STATUSES.has(file.status))
    ) {
      return { baseSha };
    }
    const sorted = files.toSorted((a, b) =>
      a.filename < b.filename ? -1 : Number(a.filename > b.filename),
    );
    return {
      baseSha,
      changedFiles: {
        base: baseSha,
        totalFiles: sorted.length,
        totalAdditions: sorted.reduce((sum, file) => sum + file.additions, 0),
        totalDeletions: sorted.reduce((sum, file) => sum + file.deletions, 0),
        files: sorted.slice(0, MAX_CHANGED_FILES).map((file) => ({
          path: file.filename,
          ...(file.previous_filename === undefined
            ? {}
            : { previousPath: file.previous_filename }),
          status: file.status,
          additions: file.additions,
          deletions: file.deletions,
        })),
      },
    };
  } catch {
    return undefined;
  }
};

export const resolveChangedFiles = async ({
  pr,
  repo,
  githubToken,
  cwd,
}: {
  pr: PullRequestDiff;
  repo: Repo;
  githubToken: string;
  cwd: string;
}): Promise<ResolvedChangedFiles | undefined> => {
  const checkout = await fromCheckout(pr, cwd);
  if (checkout !== undefined) {
    return { changedFiles: checkout, source: "checkout" };
  }
  const api = await fromApi(pr, repo, githubToken);
  return api === undefined ? undefined : { changedFiles: api, source: "api" };
};
