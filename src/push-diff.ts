import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  fromCheckout,
  fromCompare,
  type ResolvedChangedFiles,
} from "./changed-files";
import type { Repo } from "./compat";

export interface PushEvent {
  ref?: string;
  before?: string;
  repository?: { default_branch?: string };
}

export interface PushDiff {
  baseSha: string;
  resolved?: ResolvedChangedFiles;
}

// The service resolves a queue run's base itself, and a client base overrides it.
const MERGE_QUEUE_PREFIXES = ["trunk-merge/", "gh-readonly-queue/"] as const;
const BRANCH_REF_PREFIX = "refs/heads/";
const ZERO_SHA = /^0+$/;
const GIT_TIMEOUT_MS = 10_000;

const execFileAsync = promisify(execFile);

const localCommit = async (
  cwd: string,
  ref: string,
): Promise<string | undefined> => {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
      { cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS },
    );
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
};

interface ResolveArgs {
  event: PushEvent;
  headSha: string;
  repo: Repo;
  githubToken: string;
  cwd: string;
}

const diffFrom = async (
  baseSha: string,
  { headSha, repo, githubToken, cwd }: ResolveArgs,
): Promise<PushDiff> => {
  const checkout = await fromCheckout({ baseSha, headSha }, cwd);
  if (checkout !== undefined) {
    return {
      baseSha,
      resolved: { changedFiles: checkout, source: "checkout" },
    };
  }
  const compared = await fromCompare({
    base: baseSha,
    headSha,
    repo,
    githubToken,
  });
  return compared?.changedFiles === undefined
    ? { baseSha }
    : {
        baseSha,
        resolved: { changedFiles: compared.changedFiles, source: "api" },
      };
};

export interface PushBranch {
  branch: string;
  defaultBranch: string;
}

export const pushBranch = (event: PushEvent): PushBranch | undefined => {
  const ref = event.ref ?? "";
  const defaultBranch = event.repository?.default_branch;
  if (!ref.startsWith(BRANCH_REF_PREFIX) || !defaultBranch) {
    return undefined;
  }
  const branch = ref.slice(BRANCH_REF_PREFIX.length);
  return MERGE_QUEUE_PREFIXES.some((prefix) => branch.startsWith(prefix))
    ? undefined
    : { branch, defaultBranch };
};

// A work branch diffs against the default branch, never `before`: a job an
// earlier push skipped would otherwise never be asked for again.
export const resolvePushDiff = async (
  args: ResolveArgs,
): Promise<PushDiff | undefined> => {
  const { event, headSha, repo, githubToken, cwd } = args;
  const pushed = pushBranch(event);
  if (pushed === undefined || !headSha) {
    return undefined;
  }
  const { branch, defaultBranch } = pushed;

  if (branch === defaultBranch) {
    const before = event.before;
    return before && !ZERO_SHA.test(before)
      ? diffFrom(before, args)
      : undefined;
  }

  const tip = await localCommit(cwd, `refs/remotes/origin/${defaultBranch}`);
  if (tip !== undefined) {
    return diffFrom(tip, args);
  }
  const compared = await fromCompare({
    base: defaultBranch,
    headSha,
    repo,
    githubToken,
  });
  if (compared === undefined) {
    return undefined;
  }
  return compared.changedFiles === undefined
    ? { baseSha: compared.baseSha }
    : {
        baseSha: compared.baseSha,
        resolved: { changedFiles: compared.changedFiles, source: "api" },
      };
};
