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

const pushTo = (branch: string): PushEvent => ({
  ref: `refs/heads/${branch}`,
  repository: { default_branch: "main" },
});

const openPr = (
  number: number,
  headRepo: string | null = "acme/widgets",
  {
    draft = false,
    userType = "User",
  }: { draft?: boolean; userType?: string } = {},
) => ({
  number,
  draft,
  user: { type: userType },
  head: { repo: headRepo === null ? null : { full_name: headRepo } },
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

const branchReturns = (status: number, body: unknown): void =>
  reply(
    (url) =>
      decodeURIComponent(url.pathname) ===
      `/repos/acme/widgets/branches/${BRANCH}`,
    status,
    body,
  );

const rulesReturn = (status: number, body: unknown): void =>
  reply(
    (url) =>
      decodeURIComponent(url.pathname) ===
        `/repos/acme/widgets/rules/branches/${BRANCH}` &&
      url.searchParams.get("page") === null,
    status,
    body,
  );

const resolve = (
  event: PushEvent = pushTo(BRANCH),
  githubToken = "gh-token",
): Promise<number | undefined> =>
  resolvePushPullRequest({ event, repo: REPO, githubToken });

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
  it("names the open pull request from an unprotected pushed branch", async () => {
    pullsReturn(200, [openPr(41921)]);
    branchReturns(200, { name: BRANCH, protected: false });
    rulesReturn(200, [{ type: "required_signatures" }]);

    await expect(resolve()).resolves.toBe(41921);
  });

  it("takes the lowest number when several open pull requests share the branch", async () => {
    pullsReturn(200, [openPr(12), openPr(9)]);
    branchReturns(200, { name: BRANCH, protected: false });
    rulesReturn(200, []);

    await expect(resolve()).resolves.toBe(9);
  });

  it.each([
    { label: "classic protection", protectedFlag: true, rules: [] },
    {
      label: "a ruleset that requires a pull request",
      protectedFlag: false,
      rules: [{ type: "deletion" }, { type: "pull_request" }],
    },
  ])(
    "names none on a branch with $label, which is an integration branch",
    async ({ protectedFlag, rules }) => {
      pullsReturn(200, [openPr(41921)]);
      branchReturns(200, { name: BRANCH, protected: protectedFlag });
      rulesReturn(200, rules);

      await expect(resolve()).resolves.toBeUndefined();
    },
  );

  it("finds a ruleset that requires a pull request on a later page of rules", async () => {
    pullsReturn(200, [openPr(41921)]);
    branchReturns(200, { name: BRANCH, protected: false });
    const rulesPath = `/repos/acme/widgets/rules/branches/${encodeURIComponent(BRANCH)}`;
    github
      .get(GITHUB_API)
      .intercept({
        path: (path) => {
          const url = new URL(path, GITHUB_API);
          return (
            decodeURIComponent(url.pathname) ===
              `/repos/acme/widgets/rules/branches/${BRANCH}` &&
            url.searchParams.get("page") === null
          );
        },
        method: "GET",
      })
      .reply(200, JSON.stringify([{ type: "deletion" }]), {
        headers: {
          "content-type": "application/json",
          link: `<${GITHUB_API}${rulesPath}?per_page=100&page=2>; rel="next"`,
        },
      });
    reply(
      (url) =>
        decodeURIComponent(url.pathname) ===
          `/repos/acme/widgets/rules/branches/${BRANCH}` &&
        url.searchParams.get("page") === "2",
      200,
      [{ type: "pull_request" }],
    );

    await expect(resolve()).resolves.toBeUndefined();
  });

  it.each([
    {
      label: "a human's draft",
      draft: true,
      userType: "User",
      expected: 41921,
    },
    {
      label: "a bot's ready pull request",
      draft: false,
      userType: "Bot",
      expected: 41921,
    },
    {
      label: "a bot's draft, a merge queue's batch",
      draft: true,
      userType: "Bot",
      expected: undefined,
    },
  ])("keeps or drops $label", async ({ draft, userType, expected }) => {
    pullsReturn(200, [openPr(41921, "acme/widgets", { draft, userType })]);
    branchReturns(200, { name: BRANCH, protected: false });
    rulesReturn(200, []);

    await expect(resolve()).resolves.toBe(expected);
  });

  it.each([
    { label: "another repository", headRepo: "someone/widgets" },
    { label: "a deleted head repository", headRepo: null },
  ])("leaves out a pull request whose head is $label", async ({ headRepo }) => {
    pullsReturn(200, [openPr(7, headRepo), openPr(41921)]);
    branchReturns(200, { name: BRANCH, protected: false });
    rulesReturn(200, []);

    await expect(resolve()).resolves.toBe(41921);
  });

  it("matches the head repository without regard to case", async () => {
    pullsReturn(200, [openPr(41921, "Acme/Widgets")]);
    branchReturns(200, { name: BRANCH, protected: false });
    rulesReturn(200, []);

    await expect(resolve()).resolves.toBe(41921);
  });

  // Unmatched interceptors would fail the call: none of these reads the branch.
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

  it.each([
    {
      label: "the branch read",
      branch: { status: 500, body: { message: "boom" } },
      rules: { status: 200, body: [] },
    },
    {
      label: "the rules read",
      branch: { status: 200, body: { name: BRANCH, protected: false } },
      rules: { status: 500, body: { message: "boom" } },
    },
  ])(
    "names none when $label fails, as before pull requests were looked up",
    async ({ branch, rules }) => {
      pullsReturn(200, [openPr(41921)]);
      branchReturns(branch.status, branch.body);
      rulesReturn(rules.status, rules.body);

      await expect(resolve()).resolves.toBeUndefined();
    },
  );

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
    { label: "no token", event: pushTo(BRANCH), token: "" },
  ])("asks nothing for $label", async ({ event, token }) => {
    await expect(resolve(event, token)).resolves.toBeUndefined();
  });
});
