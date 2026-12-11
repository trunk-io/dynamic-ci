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
const BRANCH = "feature/x";
const HEAD_SHA = "head-sha";

const pushTo = (branch: string): PushEvent => ({
  ref: `refs/heads/${branch}`,
  repository: { default_branch: "main" },
});

const openPr = (number: number, headRepo: string | null = "acme/widgets") => ({
  number,
  head: { repo: headRepo === null ? null : { full_name: headRepo } },
});

const commitPr = (number: number, base: string, merged: boolean) => ({
  number,
  merged_at: merged ? "2026-12-10T00:00:00Z" : null,
  base: { ref: base },
});

let original: Dispatcher;
let github: MockAgent;

const reply = (
  matches: (url: URL) => boolean,
  status: number,
  body: unknown,
): void => {
  github
    .get(GITHUB_API)
    .intercept({
      path: (path) => matches(new URL(path, GITHUB_API)),
      method: "GET",
    })
    .reply(status, JSON.stringify(body), {
      headers: { "content-type": "application/json" },
    });
};

const pullsReturn = (status: number, body: unknown): void =>
  reply(
    (url) =>
      url.pathname === "/repos/acme/widgets/pulls" &&
      url.searchParams.get("head") === `acme:${BRANCH}` &&
      url.searchParams.get("state") === "open",
    status,
    body,
  );

const commitPullsReturn = (status: number, body: unknown): void =>
  reply(
    (url) => url.pathname === `/repos/acme/widgets/commits/${HEAD_SHA}/pulls`,
    status,
    body,
  );

const resolve = ({
  event = pushTo(BRANCH),
  githubToken = "gh-token",
  headSha = HEAD_SHA,
}: {
  event?: PushEvent;
  githubToken?: string;
  headSha?: string;
} = {}): Promise<number | undefined> =>
  resolvePushPullRequest({ event, headSha, repo: REPO, githubToken });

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
  it("names the open pull request the push iterates on", async () => {
    pullsReturn(200, [openPr(41921)]);
    commitPullsReturn(200, [commitPr(41921, "main", false)]);

    await expect(resolve()).resolves.toBe(41921);
  });

  it("takes the lowest number when several open pull requests share the branch", async () => {
    pullsReturn(200, [openPr(12), openPr(9)]);
    commitPullsReturn(200, []);

    await expect(resolve()).resolves.toBe(9);
  });

  it("names none when the push merged a pull request into the branch, which is landed work", async () => {
    pullsReturn(200, [openPr(41921)]);
    commitPullsReturn(200, [commitPr(500, BRANCH, true)]);

    await expect(resolve()).resolves.toBeUndefined();
  });

  it.each([
    { label: "merged into another branch", pr: commitPr(500, "main", true) },
    { label: "still open into this branch", pr: commitPr(500, BRANCH, false) },
  ])(
    "keeps the open pull request when the commit's other pull request is $label",
    async ({ pr }) => {
      pullsReturn(200, [openPr(41921)]);
      commitPullsReturn(200, [pr]);

      await expect(resolve()).resolves.toBe(41921);
    },
  );

  it.each([
    { label: "another repository", headRepo: "someone/widgets" },
    { label: "a deleted head repository", headRepo: null },
  ])("leaves out a pull request whose head is $label", async ({ headRepo }) => {
    pullsReturn(200, [openPr(7, headRepo), openPr(41921)]);
    commitPullsReturn(200, []);

    await expect(resolve()).resolves.toBe(41921);
  });

  it("matches the head repository without regard to case", async () => {
    pullsReturn(200, [openPr(41921, "Acme/Widgets")]);
    commitPullsReturn(200, []);

    await expect(resolve()).resolves.toBe(41921);
  });

  // No commit interceptor: these must not read the commit's pull requests.
  it.each([
    { label: "no open pull request yet", status: 200, body: [] },
    {
      label: "only another repository's pull request",
      status: 200,
      body: [openPr(7, "someone/widgets")],
    },
    { label: "a failed read", status: 500, body: { message: "boom" } },
  ])("names none on $label", async ({ status, body }) => {
    pullsReturn(status, body);

    await expect(resolve()).resolves.toBeUndefined();
  });

  it("names none when the commit's pull requests cannot be read", async () => {
    pullsReturn(200, [openPr(41921)]);
    commitPullsReturn(500, { message: "boom" });

    await expect(resolve()).resolves.toBeUndefined();
  });

  it.each([
    { label: "the default branch", args: { event: pushTo("main") } },
    {
      label: "a GitHub queue branch",
      args: { event: pushTo("gh-readonly-queue/main/pr-1-abc") },
    },
    {
      label: "a Trunk queue branch",
      args: { event: pushTo("trunk-merge/pr-1/abc") },
    },
    {
      label: "a tag",
      args: {
        event: { ref: "refs/tags/v1", repository: { default_branch: "main" } },
      },
    },
    { label: "no token", args: { githubToken: "" } },
    { label: "no head commit", args: { headSha: "" } },
  ])("asks nothing for $label", async ({ args }) => {
    await expect(resolve(args)).resolves.toBeUndefined();
  });
});
