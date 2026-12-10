import * as core from "@actions/core";
import type { Repo } from "./compat";
import { githubClient } from "./github";
import { type PushEvent, pushBranch } from "./push-diff";

const API_TIMEOUT_MS = 10_000;

type GitHubClient = ReturnType<typeof githubClient>;

interface BranchArgs {
  octokit: GitHubClient;
  repo: Repo;
  branch: string;
}

const classicProtection = async ({
  octokit,
  repo,
  branch,
}: BranchArgs): Promise<boolean> => {
  const { data } = await octokit.rest.repos.getBranch({
    owner: repo.owner,
    repo: repo.name,
    branch,
    request: { signal: AbortSignal.timeout(API_TIMEOUT_MS) },
  });
  return data.protected;
};

const rulesetRequiresPullRequest = async ({
  octokit,
  repo,
  branch,
}: BranchArgs): Promise<boolean> => {
  const rules = await octokit.paginate(octokit.rest.repos.getBranchRules, {
    owner: repo.owner,
    repo: repo.name,
    branch,
    per_page: 100,
    request: { signal: AbortSignal.timeout(API_TIMEOUT_MS) },
  });
  return rules.some((rule) => rule.type === "pull_request");
};

// Typed non-null, but GitHub sends null once the head repository is deleted.
const headRepositoryOf = (
  repo: { full_name: string } | null,
): string | undefined => repo?.full_name.toLowerCase();

export const resolvePushPullRequest = async ({
  event,
  repo,
  githubToken,
}: {
  event: PushEvent;
  repo: Repo;
  githubToken: string;
}): Promise<number | undefined> => {
  const pushed = pushBranch(event);
  if (
    githubToken === "" ||
    pushed === undefined ||
    pushed.branch === pushed.defaultBranch
  ) {
    return undefined;
  }
  try {
    const octokit = githubClient(githubToken);
    const { data } = await octokit.rest.pulls.list({
      owner: repo.owner,
      repo: repo.name,
      head: `${repo.owner}:${pushed.branch}`,
      state: "open",
      per_page: 100,
      request: { signal: AbortSignal.timeout(API_TIMEOUT_MS) },
    });
    const thisRepository = `${repo.owner}/${repo.name}`.toLowerCase();
    // A bot's draft is a merge queue's batch (Mergify's), not a pull request someone iterates on.
    const numbers = data.flatMap((pr) =>
      headRepositoryOf(pr.head.repo) === thisRepository &&
      !(pr.draft === true && pr.user?.type === "Bot")
        ? [pr.number]
        : [],
    );
    if (numbers.length === 0) {
      return undefined;
    }
    // A protected branch is an integration branch: its pushes are landed work, not the PR's iterations.
    const branchArgs = { octokit, repo, branch: pushed.branch };
    const protections = await Promise.all([
      classicProtection(branchArgs),
      rulesetRequiresPullRequest(branchArgs),
    ]);
    if (protections.some(Boolean)) {
      core.info(
        `${pushed.branch} is a protected branch, so this push is decided without its open pull request.`,
      );
      return undefined;
    }
    return Math.min(...numbers);
  } catch (error) {
    core.info(
      `Could not read this push's pull request, so it is decided as a branch push: ${String(error)}`,
    );
    return undefined;
  }
};
