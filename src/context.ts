import { readFileSync } from "node:fs";
import { warn } from "./annotations";
import { resolveCheckRunName } from "./check-run-name";
import type { DynamicCiRequest, Repo } from "./compat";
import * as z from "zod";
import {
  type ActionInputs,
  type JobIdentity,
  MAX_JOB_IDENTITY_LENGTH,
} from "./inputs";
import {
  type ChangedFilesSource,
  type PullRequestDiff,
  type ResolvedChangedFiles,
  resolveChangedFiles,
} from "./changed-files";
import { resolvePushDiff } from "./push-diff";
import { resolvePushPullRequest } from "./push-pull-request";
import {
  type WorkflowFileShaSource,
  resolveWorkflowFileSha,
} from "./workflow-file-sha";

/** The subset of the GitHub event payload we read (unknown keys are stripped). */
const GitHubEventSchema = z.object({
  number: z.number().optional(),
  ref: z.string().optional(),
  before: z.string().optional(),
  repository: z.object({ default_branch: z.string().optional() }).optional(),
  pull_request: z
    .object({
      number: z.number().optional(),
      changed_files: z.number().optional(),
      additions: z.number().optional(),
      deletions: z.number().optional(),
      base: z
        .object({ sha: z.string().optional(), ref: z.string().optional() })
        .optional(),
      head: z
        .object({
          sha: z.string().optional(),
          ref: z.string().optional(),
          repo: z.object({ full_name: z.string().optional() }).optional(),
        })
        .optional(),
    })
    .optional(),
});
/**
 * The parsed event shape. Declared explicitly (rather than `z.infer`) so the
 * exported helpers that take it stay emittable under `isolatedDeclarations`; the
 * schema above is the runtime guard that replaces an unchecked `as` cast.
 */
interface GitHubEvent {
  number?: number;
  ref?: string;
  before?: string;
  repository?: { default_branch?: string };
  pull_request?: {
    number?: number;
    changed_files?: number;
    additions?: number;
    deletions?: number;
    base?: { sha?: string; ref?: string };
    head?: { sha?: string; ref?: string; repo?: { full_name?: string } };
  };
}

const readEvent = (): GitHubEvent => {
  const path = process.env["GITHUB_EVENT_PATH"];
  if (!path) {
    return {};
  }
  try {
    return GitHubEventSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch (error) {
    warn(`Could not read GITHUB_EVENT_PATH: ${String(error)}`);
    return {};
  }
};

/** Resolve repo host/owner/name from runner env (`GITHUB_REPOSITORY`, `GITHUB_SERVER_URL`). */
/**
 * Whether this is a `pull_request` run for a pull request from a fork. GitHub
 * gives such a run no repository secrets, so it has no token to send.
 */
export const isForkPullRequest = (): boolean => {
  if (process.env["GITHUB_EVENT_NAME"] !== "pull_request") {
    return false;
  }
  const headRepo = readEvent().pull_request?.head?.repo?.full_name;
  return (
    headRepo !== undefined && headRepo !== process.env["GITHUB_REPOSITORY"]
  );
};

export const parseRepo = (): Repo => {
  const [owner = "", name = ""] = (
    process.env["GITHUB_REPOSITORY"] ?? ""
  ).split("/");
  let host = "github.com";
  try {
    host = new URL(process.env["GITHUB_SERVER_URL"] ?? "https://github.com")
      .host;
  } catch {
    // Keep the default host.
  }
  return { host, owner, name };
};

/** Prefer the PR head branch; fall back to the ref name for non-PR events. */
export const resolveBranch = (event: GitHubEvent): string =>
  process.env["GITHUB_HEAD_REF"] ||
  event.pull_request?.head?.ref ||
  process.env["GITHUB_REF_NAME"] ||
  "";

/**
 * The workflow file path from `GITHUB_WORKFLOW_REF`
 * (`{owner}/{repo}/{path}@{ref}`), e.g. `.github/workflows/ci.yml`. The service
 * matches it against the workflow it has ingested to enumerate that workflow's jobs.
 */
export const resolveWorkflowPath = (): string => {
  const withoutRef =
    (process.env["GITHUB_WORKFLOW_REF"] ?? "").split("@")[0] ?? "";
  const prefix = `${process.env["GITHUB_REPOSITORY"] ?? ""}/`;
  return withoutRef.startsWith(prefix)
    ? withoutRef.slice(prefix.length)
    : withoutRef;
};

/** Parse `GITHUB_RUN_ATTEMPT` (always ≥1 on a runner); default to 1. */
const resolveRunAttempt = (): number => {
  const attempt = Number.parseInt(process.env["GITHUB_RUN_ATTEMPT"] ?? "", 10);
  return Number.isFinite(attempt) && attempt > 0 ? attempt : 1;
};

const pullRequestDiff = (
  event: GitHubEvent,
  prNumber: number | null,
): PullRequestDiff | undefined => {
  const pr = event.pull_request;
  const baseSha = pr?.base?.sha;
  const headSha = pr?.head?.sha;
  if (pr === undefined || prNumber === null || !baseSha || !headSha) {
    return undefined;
  }
  return {
    number: prNumber,
    baseSha,
    headSha,
    ...(pr.changed_files === undefined
      ? {}
      : { changedFiles: pr.changed_files }),
    ...(pr.additions === undefined ? {} : { additions: pr.additions }),
    ...(pr.deletions === undefined ? {} : { deletions: pr.deletions }),
  };
};

const filterJobIdentity = (
  job: JobIdentity,
): Pick<
  DynamicCiRequest,
  "filterJobKey" | "jobWorkflowRef" | "jobWorkflowSha" | "checkRunId"
> => {
  const filterJobKey = process.env["GITHUB_JOB"] ?? "";
  return {
    ...(filterJobKey !== "" && filterJobKey.length <= MAX_JOB_IDENTITY_LENGTH
      ? { filterJobKey }
      : {}),
    ...(job.workflowRef === undefined
      ? {}
      : { jobWorkflowRef: job.workflowRef }),
    ...(job.workflowSha === undefined
      ? {}
      : { jobWorkflowSha: job.workflowSha }),
    ...(job.checkRunId === undefined ? {} : { checkRunId: job.checkRunId }),
  };
};

export interface BuiltRequest {
  request: DynamicCiRequest;
  /** Absent when `changedFiles` was not sent and Trunk will fetch the diff. */
  changedFilesSource?: ChangedFilesSource;
  /** Absent when no `workflowFileSha` was sent, so matrix jobs are decided whole. */
  workflowFileShaSource?: WorkflowFileShaSource;
}

/**
 * Assemble the request payload from action inputs plus the GitHub context
 * (env vars + event payload), and the changed files where they can be read.
 */
export const buildRequest = async (
  inputs: ActionInputs,
): Promise<BuiltRequest> => {
  const event = readEvent();
  const headSha =
    event.pull_request?.head?.sha || process.env["GITHUB_SHA"] || "";
  const eventPrNumber = event.pull_request?.number ?? event.number ?? null;
  const repo = parseRepo();
  const pr = pullRequestDiff(event, eventPrNumber);
  const cwd = process.env["GITHUB_WORKSPACE"] || process.cwd();
  const workflowPath = resolveWorkflowPath();
  const changes = async (): Promise<
    { baseSha: string | null; resolved?: ResolvedChangedFiles } | undefined
  > => {
    if (pr !== undefined) {
      const resolved = await resolveChangedFiles({
        pr,
        repo,
        githubToken: inputs.githubToken,
        cwd,
      });
      return { baseSha: pr.baseSha, ...(resolved && { resolved }) };
    }
    if (process.env["GITHUB_EVENT_NAME"] !== "push") {
      return undefined;
    }
    return resolvePushDiff({
      event,
      headSha,
      repo,
      githubToken: inputs.githubToken,
      cwd,
    });
  };
  // In parallel: the first two read the checkout first and fall back to one API call.
  const [diff, workflowFile, checkRunName, pushPrNumber] = await Promise.all([
    changes(),
    resolveWorkflowFileSha({
      commitSha: process.env["GITHUB_SHA"] ?? "",
      path: workflowPath,
      repo,
      githubToken: inputs.githubToken,
      cwd,
    }),
    resolveCheckRunName({
      job: inputs.job,
      repo,
      githubToken: inputs.githubToken,
    }),
    eventPrNumber === null && process.env["GITHUB_EVENT_NAME"] === "push"
      ? resolvePushPullRequest({
          event,
          headSha,
          repo,
          githubToken: inputs.githubToken,
        })
      : undefined,
  ]);
  const prNumber = eventPrNumber ?? pushPrNumber ?? null;

  const baseSha = event.pull_request?.base?.sha ?? diff?.baseSha ?? null;
  const resolved = diff?.resolved;
  const request: DynamicCiRequest = {
    repo,
    commitSha: headSha,
    baseSha,
    branch: resolveBranch(event),
    prNumber,
    runId: process.env["GITHUB_RUN_ID"] ?? "",
    runAttempt: resolveRunAttempt(),
    ...(process.env["GITHUB_TRIGGERING_ACTOR"]
      ? { triggeringActor: process.env["GITHUB_TRIGGERING_ACTOR"] }
      : {}),
    ...(process.env["GITHUB_EVENT_NAME"]
      ? { eventName: process.env["GITHUB_EVENT_NAME"] }
      : {}),
    workflowPath,
    ...(workflowFile === undefined
      ? {}
      : { workflowFileSha: workflowFile.sha }),
    ...filterJobIdentity(inputs.job),
    ...(checkRunName === undefined ? {} : { checkRunName }),
    jobKeys: inputs.jobKeys,
    ...(inputs.ignoreSignals.length > 0
      ? { ignoreSignals: inputs.ignoreSignals }
      : {}),
    ...(resolved === undefined ? {} : { changedFiles: resolved.changedFiles }),
    ...(inputs.impacts === undefined ? {} : { impacts: inputs.impacts }),
    ...(inputs.matrices === undefined
      ? {}
      : {
          matrixRows: inputs.matrices.matrixRows,
          ...(inputs.matrices.matrixRowsOmitted.length > 0
            ? { matrixRowsOmitted: inputs.matrices.matrixRowsOmitted }
            : {}),
        }),
  };
  return {
    request,
    ...(resolved === undefined ? {} : { changedFilesSource: resolved.source }),
    ...(workflowFile === undefined
      ? {}
      : { workflowFileShaSource: workflowFile.source }),
  };
};
