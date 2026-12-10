import {
  getGlobalDispatcher,
  MockAgent,
  setGlobalDispatcher,
  type Dispatcher,
} from "undici";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PushEvent } from "../push-diff";
import { resolvePushPullRequest } from "../push-pull-request";

const REPO = { host: "github.com", owner: "acme", name: "widgets" };
const GITHUB_API = "https://api.github.test";

const pushTo = (branch: string): PushEvent => ({
  ref: `refs/heads/${branch}`,
  repository: { default_branch: "main" },
});

let original: Dispatcher;
let github: MockAgent;
const pullsReturn = (head: string, status: number, body: unknown): void => {
  github
    .get(GITHUB_API)
    .intercept({
      path: (path) => {
        const url = new URL(path, GITHUB_API);
        return (
          url.pathname === "/repos/acme/widgets/pulls" &&
          url.searchParams.get("head") === head &&
          url.searchParams.get("state") === "open"
        );
      },
      method: "GET",
    })
    .reply(status, JSON.stringify(body), {
      headers: { "content-type": "application/json" },
    });
};

beforeEach(() => {
  original = getGlobalDispatcher();
  github = new MockAgent();
  github.disableNetConnect();
  setGlobalDispatcher(github);
  vi.stubEnv("GITHUB_API_URL", GITHUB_API);
});
afterEach(async () => {
  setGlobalDispatcher(original);
  await github.close();
  vi.unstubAllEnvs();
});

describe("resolvePushPullRequest", () => {
  it("names the open pull request from the pushed branch", async () => {
    pullsReturn("acme:feature/x", 200, [{ number: 41921 }]);

    await expect(
      resolvePushPullRequest({
        event: pushTo("feature/x"),
        repo: REPO,
        githubToken: "gh-token",
      }),
    ).resolves.toBe(41921);
  });

  it("takes the lowest number when several open pull requests share the branch", async () => {
    pullsReturn("acme:feature/x", 200, [{ number: 12 }, { number: 9 }]);

    await expect(
      resolvePushPullRequest({
        event: pushTo("feature/x"),
        repo: REPO,
        githubToken: "gh-token",
      }),
    ).resolves.toBe(9);
  });

  it.each([
    { label: "no open pull request yet", status: 200, body: [] },
    { label: "a failed read", status: 500, body: { message: "boom" } },
  ])("names none on $label", async ({ status, body }) => {
    pullsReturn("acme:feature/x", status, body);

    await expect(
      resolvePushPullRequest({
        event: pushTo("feature/x"),
        repo: REPO,
        githubToken: "gh-token",
      }),
    ).resolves.toBeUndefined();
  });

  // No interceptor: disableNetConnect fails any call these make.
  it.each([
    { label: "the default branch", event: pushTo("main"), token: "gh-token" },
    {
      label: "a GitHub queue branch",
      event: pushTo("gh-readonly-queue/main/pr-1-abc"),
      token: "gh-token",
    },
    {
      label: "a Trunk queue branch",
      event: pushTo("trunk-merge/pr-1/abc"),
      token: "gh-token",
    },
    {
      label: "a tag",
      event: { ref: "refs/tags/v1", repository: { default_branch: "main" } },
      token: "gh-token",
    },
    { label: "no token", event: pushTo("feature/x"), token: "" },
  ])("asks nothing for $label", async ({ event, token }) => {
    await expect(
      resolvePushPullRequest({ event, repo: REPO, githubToken: token }),
    ).resolves.toBeUndefined();
  });
});
