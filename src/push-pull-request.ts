import * as core from "@actions/core";
import type { Repo } from "./compat";
import { githubClient } from "./github";
import { type PushEvent, pushBranch } from "./push-diff";

const API_TIMEOUT_MS = 10_000;

// Typed non-null, but GitHub sends null once the head repository is deleted.
const headRepositoryOf = (
  repo: { full_name: string } | null,
): string | undefined => repo?.full_name.toLowerCase();

export const resolvePushPullRequest = async ({
  event,
  headSha,
  repo,
  githubToken,
}: {
  event: PushEvent;
  headSha: string;
  repo: Repo;
  githubToken: string;
}): Promise<number | undefined> => {
  const pushed = pushBranch(event);
  if (
    githubToken === "" ||
    headSha === "" ||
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
    const numbers = data.flatMap((pr) =>
      headRepositoryOf(pr.head.repo) === thisRepository ? [pr.number] : [],
    );
    if (numbers.length === 0) {
      return undefined;
    }
    const { data: landing } =
      await octokit.rest.repos.listPullRequestsAssociatedWithCommit({
        owner: repo.owner,
        repo: repo.name,
        commit_sha: headSha,
        per_page: 100,
        request: { signal: AbortSignal.timeout(API_TIMEOUT_MS) },
      });
    // A pull request merged into this branch made the push: landed work, not an iteration of its open one.
    if (
      landing.some(
        (pr) => pr.merged_at !== null && pr.base.ref === pushed.branch,
      )
    ) {
      core.info(
        `This push to ${pushed.branch} merged a pull request, so it is decided without the branch's open pull request.`,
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
