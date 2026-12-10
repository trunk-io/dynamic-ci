import * as core from "@actions/core";
import type { Repo } from "./compat";
import { githubClient } from "./github";
import { type PushEvent, pushBranch } from "./push-diff";

const API_TIMEOUT_MS = 10_000;

/** A push event names no pull request; without one Trunk decides the run as if none existed. */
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
    const { data } = await githubClient(githubToken).rest.pulls.list({
      owner: repo.owner,
      repo: repo.name,
      head: `${repo.owner}:${pushed.branch}`,
      state: "open",
      per_page: 100,
      request: { signal: AbortSignal.timeout(API_TIMEOUT_MS) },
    });
    const numbers = data.map((pr) => pr.number);
    // Lowest wins, as Trunk picks among pull requests sharing a branch.
    return numbers.length === 0 ? undefined : Math.min(...numbers);
  } catch (error) {
    core.debug(`Could not read this push's pull request: ${String(error)}`);
    return undefined;
  }
};
