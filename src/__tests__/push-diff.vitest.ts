import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getGlobalDispatcher,
  MockAgent,
  setGlobalDispatcher,
  type Dispatcher,
} from "undici";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type PushEvent, resolvePushDiff } from "../push-diff";

const REPO = { host: "github.com", owner: "acme", name: "widgets" };
const GITHUB_API = "https://api.github.test";
const ZERO = "0".repeat(40);

let original: Dispatcher;
let github: MockAgent;
const compareReturns = (range: string, status: number, body: unknown): void => {
  github
    .get(GITHUB_API)
    .intercept({
      path: (path) =>
        path.startsWith(`/repos/acme/widgets/compare/${range}?`) ||
        path === `/repos/acme/widgets/compare/${range}`,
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

/**
 * `main` at `before` then `head` (which adds `landed.txt`), and `feature`
 * branched from `before` with `feature.txt`, so main's later commit is not in
 * the feature diff.
 */
const repo = (): {
  dir: string;
  git: (...args: readonly string[]) => string;
  before: string;
  head: string;
  feature: string;
} => {
  const dir = mkdtempSync(join(tmpdir(), "dci-push-"));
  const git = (...args: readonly string[]): string =>
    execFileSync("git", [...args], {
      cwd: dir,
      encoding: "utf8",
      env: {
        PATH: process.env["PATH"] ?? "",
        HOME: dir,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.com",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.com",
      },
    }).trim();
  const commit = (path: string, content: string): string => {
    writeFileSync(join(dir, path), content);
    git("add", ".");
    git("commit", "--quiet", "-m", path);
    return git("rev-parse", "HEAD");
  };

  git("init", "--quiet", "--initial-branch=main");
  const before = commit("base.txt", "a\n");
  git("checkout", "--quiet", "-b", "feature");
  const feature = commit("feature.txt", "f\ng\n");
  git("checkout", "--quiet", "main");
  const head = commit("landed.txt", "x\n");
  return { dir, git, before, head, feature };
};

const push = (branch: string, before?: string): PushEvent => ({
  ref: `refs/heads/${branch}`,
  ...(before === undefined ? {} : { before }),
  repository: { default_branch: "main" },
});

const resolve = (
  event: PushEvent,
  headSha: string,
  cwd: string,
  githubToken = "gh-token",
) => resolvePushDiff({ event, headSha, repo: REPO, githubToken, cwd });

const file = (path: string, additions: number) => ({
  path,
  status: "added",
  additions,
  deletions: 0,
});

describe("a push to the default branch", () => {
  it("diffs against the commit it replaced", async () => {
    const { dir, before, head } = repo();

    expect(await resolve(push("main", before), head, dir)).toEqual({
      baseSha: before,
      resolved: {
        source: "checkout",
        changedFiles: {
          base: before,
          totalFiles: 1,
          totalAdditions: 1,
          totalDeletions: 0,
          files: [file("landed.txt", 1)],
        },
      },
    });
  });

  it("asks the compare API when the checkout lacks `before`", async () => {
    const before = "b".repeat(40);
    compareReturns(`${before}...${"h".repeat(40)}`, 200, {
      base_commit: { sha: before },
      files: [
        { filename: "z.ts", status: "added", additions: 2, deletions: 0 },
        { filename: "a.ts", status: "modified", additions: 1, deletions: 3 },
      ],
    });

    expect(
      await resolve(push("main", before), "h".repeat(40), tmpdir()),
    ).toEqual({
      baseSha: before,
      resolved: {
        source: "api",
        changedFiles: {
          base: before,
          totalFiles: 2,
          totalAdditions: 3,
          totalDeletions: 3,
          files: [
            { path: "a.ts", status: "modified", additions: 1, deletions: 3 },
            { path: "z.ts", status: "added", additions: 2, deletions: 0 },
          ],
        },
      },
    });
  });

  it("still sends the base when no one can list the files", async () => {
    const before = "b".repeat(40);
    compareReturns(`${before}...${"h".repeat(40)}`, 500, { message: "boom" });

    expect(
      await resolve(push("main", before), "h".repeat(40), tmpdir()),
    ).toEqual({ baseSha: before });
  });

  it("has no base when the push created the branch", async () => {
    const { dir, head } = repo();

    expect(await resolve(push("main", ZERO), head, dir)).toBeUndefined();
  });
});

describe("a push to another branch", () => {
  it("diffs against the local default-branch tip through the merge base", async () => {
    const { dir, git, head, feature } = repo();
    git("update-ref", "refs/remotes/origin/main", head);

    expect(await resolve(push("feature", feature), feature, dir)).toEqual({
      baseSha: head,
      resolved: {
        source: "checkout",
        changedFiles: {
          base: head,
          totalFiles: 1,
          totalAdditions: 2,
          totalDeletions: 0,
          files: [file("feature.txt", 2)],
        },
      },
    });
  });

  it("asks the compare API for the default branch when the checkout lacks it", async () => {
    const tip = "m".repeat(40);
    compareReturns(`main...${"h".repeat(40)}`, 200, {
      base_commit: { sha: tip },
      files: [
        { filename: "f.ts", status: "added", additions: 4, deletions: 0 },
      ],
    });

    expect(
      await resolve(push("feature", "p".repeat(40)), "h".repeat(40), tmpdir()),
    ).toEqual({
      baseSha: tip,
      resolved: {
        source: "api",
        changedFiles: {
          base: tip,
          totalFiles: 1,
          totalAdditions: 4,
          totalDeletions: 0,
          files: [file("f.ts", 4)],
        },
      },
    });
  });

  // 300 is GitHub's cap, so a full page cannot give the totals.
  it("sends only the base when the comparison may be cut off", async () => {
    const tip = "m".repeat(40);
    compareReturns(`main...${"h".repeat(40)}`, 200, {
      base_commit: { sha: tip },
      files: Array.from({ length: 300 }, (_u, i) => ({
        filename: `f${String(i)}.ts`,
        status: "added",
        additions: 1,
        deletions: 0,
      })),
    });

    expect(await resolve(push("feature"), "h".repeat(40), tmpdir())).toEqual({
      baseSha: tip,
    });
  });

  it("has no base without a local default branch or a token", async () => {
    expect(
      await resolve(push("feature"), "h".repeat(40), tmpdir(), ""),
    ).toBeUndefined();
  });
});

// disableNetConnect fails any request that is made, so these prove none is.
describe("pushes left to the service", () => {
  it.each([
    [
      "a Trunk merge-queue branch",
      push("trunk-merge/main/1/abc", "b".repeat(40)),
    ],
    [
      "a GitHub merge-queue branch",
      push("gh-readonly-queue/main/pr-1-abc", "b".repeat(40)),
    ],
    [
      "a tag",
      {
        ref: "refs/tags/v1",
        before: "b".repeat(40),
        repository: { default_branch: "main" },
      },
    ],
    ["a payload with no default branch", { ref: "refs/heads/main" }],
  ])("has no base for %s", async (_name, event) => {
    expect(await resolve(event, "h".repeat(40), tmpdir())).toBeUndefined();
  });
});
