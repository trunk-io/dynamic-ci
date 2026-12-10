import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { delay, http, HttpResponse } from "msw";
import { getGlobalDispatcher, MockAgent, setGlobalDispatcher } from "undici";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { createServer, type ServerApi } from "./__fixtures__/msw";
import {
  PLAN_REASON,
  PLAN_STATUS,
  PLAN_INPUT_SOURCE,
  PlanRequestMetrics,
} from "../telemetry/protos";
import { runAction } from "../main";
import type { DynamicCiResponse } from "../compat";

const API_BASE = "https://dynamic-ci.test";
const API_URL = `${API_BASE}/v2/dynamic-ci/generate-plan`;
const TELEMETRY_URL =
  "https://telemetry.dynamic-ci.test/v1/dynamic-ci/plan-metrics";
const TELEMETRY_V2_URL = `${API_BASE}/v2/telemetry/v1/metrics`;

/** Status/reason are read back as raw protobuf field bytes; see decodeTelemetry. */
let telemetryPosts: Uint8Array[] = [];

/**
 * `runAction` drives the real `@actions/core`, so its `::notice`/`::warning`
 * commands would otherwise be interpreted by the runner executing this suite and
 * land as annotations on *this* repo's CI. Captured for the whole file, both to
 * keep the job's own annotation list clean and because the captured text is what
 * the annotation assertions read.
 */
let stdoutChunks: string[] = [];
const stdout = (): string => stdoutChunks.join("");

const skipUnitTests: DynamicCiResponse = {
  jobs: [
    {
      jobKey: "unit-tests",
      run: false,
      summary: "Skip — 99% historical pass rate and no impacted files.",
      signals: [
        {
          type: "historical-pass-rate",
          recommendation: "VOTE_NO_RUN",
          message: "99% over 30d",
          ignored: false,
        },
        {
          type: "force-override",
          recommendation: "ABSTAIN",
          message: "No override for this job.",
          ignored: false,
        },
      ],
    },
  ],
};

// Fixed paths for the whole file: `core.summary` caches its resolved file path on
// the first write, so a per-test path would leave later tests reading a stale file.
let workspace: string;
let outputPath: string;
let summaryPath: string;
let eventPath: string;

const decodeTelemetry = (
  payload: Uint8Array,
): {
  actionVersion: string;
  status: number;
  reason: string;
  attempts: number;
  durationMs: number;
  changedFilesSource: number;
  workflowFileShaSource: number;
} => {
  const decoded = PlanRequestMetrics.decode(payload) as unknown as {
    action_version?: string;
    status?: number;
    reason?: string;
    attempts?: number;
    // protobufjs decodes int64 as a `Long` object, not a number, so `seconds` is
    // deliberately untyped here and converted below.
    duration?: { seconds?: unknown; nanos?: number };
    changed_files_source?: number;
    workflow_file_sha_source?: number;
  };
  return {
    actionVersion: decoded.action_version ?? "",
    status: decoded.status ?? 0,
    reason: decoded.reason ?? "",
    attempts: decoded.attempts ?? 0,
    durationMs:
      Number(decoded.duration?.seconds ?? 0) * 1_000 +
      (decoded.duration?.nanos ?? 0) / 1_000_000,
    changedFilesSource: decoded.changed_files_source ?? 0,
    workflowFileShaSource: decoded.workflow_file_sha_source ?? 0,
  };
};

/** Parse the `name<<delimiter\nvalue\ndelimiter` protocol @actions/core writes. */
const readOutputs = (): Record<string, string> => {
  const lines = readFileSync(outputPath, "utf8").split(/\r?\n/);
  const outputs: Record<string, string> = {};
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^(.+?)<<(ghadelimiter_[0-9a-f-]+)$/.exec(lines[index] ?? "");
    if (!match) {
      continue;
    }
    const key = match[1] ?? "";
    const delimiter = match[2] ?? "";
    const value: string[] = [];
    for (
      index += 1;
      index < lines.length && lines[index] !== delimiter;
      index += 1
    ) {
      value.push(lines[index] ?? "");
    }
    outputs[key] = value.join("\n");
  }
  return outputs;
};

const PR_EVENT = {
  pull_request: {
    number: 42,
    base: { sha: "base-sha", ref: "main" },
    head: { sha: "head-sha", ref: "feature/x" },
  },
};

const stubRunnerEnv = ({
  token = "test-token",
  omitToken = false,
  jobKeys = "",
  ignoreSignals = "",
  enableAnnotation = "false",
  impacts = "",
  matrices = "",
  jobWorkflowRef = "",
  jobWorkflowSha = "",
  jobCheckRunId = "",
}: {
  token?: string;
  omitToken?: boolean;
  jobKeys?: string;
  ignoreSignals?: string;
  enableAnnotation?: string;
  impacts?: string;
  matrices?: string;
  jobWorkflowRef?: string;
  jobWorkflowSha?: string;
  jobCheckRunId?: string;
} = {}): void => {
  vi.stubEnv("INPUT_TOKEN", omitToken ? undefined : token);
  vi.stubEnv("INPUT_JOB-KEYS", jobKeys);
  vi.stubEnv("INPUT_IGNORE-SIGNALS", ignoreSignals);
  vi.stubEnv("INPUT_ENABLE-ANNOTATION", enableAnnotation);
  vi.stubEnv("INPUT_IMPACTS", impacts);
  vi.stubEnv("INPUT_MATRICES", matrices);
  vi.stubEnv("INPUT_JOB-WORKFLOW-REF", jobWorkflowRef);
  vi.stubEnv("INPUT_JOB-WORKFLOW-SHA", jobWorkflowSha);
  vi.stubEnv("INPUT_JOB-CHECK-RUN-ID", jobCheckRunId);
  vi.stubEnv("TRUNK_PUBLIC_API_ADDRESS", API_BASE);
  vi.stubEnv("TRUNK_DYNAMIC_CI_MAX_ATTEMPTS", "1");
  vi.stubEnv("GITHUB_OUTPUT", outputPath);
  vi.stubEnv("GITHUB_STEP_SUMMARY", summaryPath);
  vi.stubEnv("GITHUB_EVENT_PATH", eventPath);
  vi.stubEnv("GITHUB_REPOSITORY", "trunk-io/example");
  vi.stubEnv("GITHUB_SERVER_URL", "https://github.com");
  vi.stubEnv(
    "GITHUB_WORKFLOW_REF",
    "trunk-io/example/.github/workflows/pr.yaml@refs/pull/42/merge",
  );
  vi.stubEnv("GITHUB_RUN_ID", "7890123456");
  vi.stubEnv("GITHUB_RUN_ATTEMPT", "2");
  vi.stubEnv("GITHUB_TRIGGERING_ACTOR", "octocat");
  vi.stubEnv("GITHUB_EVENT_NAME", "pull_request");
  vi.stubEnv("GITHUB_SHA", "head-sha");
  vi.stubEnv("GITHUB_HEAD_REF", "feature/x");
  vi.stubEnv("GITHUB_REF_NAME", "42/merge");
};

describe("the action end to end", () => {
  let server: ServerApi;

  beforeAll(() => {
    workspace = mkdtempSync(join(tmpdir(), "dynamic-ci-filter-"));
    outputPath = join(workspace, "outputs.txt");
    summaryPath = join(workspace, "summary.md");
    eventPath = join(workspace, "event.json");
    writeFileSync(eventPath, JSON.stringify(PR_EVENT));

    server = createServer([
      () => http.post(API_URL, () => HttpResponse.json(skipUnitTests)),
      // Registered for every case: msw is configured to error on an unhandled
      // request, and the telemetry lane must never influence the action's outcome.
      () =>
        http.post(TELEMETRY_URL, async ({ request: received }) => {
          telemetryPosts.push(new Uint8Array(await received.arrayBuffer()));
          return new HttpResponse(null, { status: 200 });
        }),
    ]);
    server.start();
  });

  beforeEach(() => {
    writeFileSync(outputPath, "");
    writeFileSync(summaryPath, "");
    telemetryPosts = [];
    stdoutChunks = [];
    vi.spyOn(process.stdout, "write").mockImplementation(
      (chunk: unknown): boolean => {
        stdoutChunks.push(String(chunk));
        return true;
      },
    );
    server.reset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  afterAll(() => {
    server.close();
  });

  it("writes a skip verdict as a 'false' job output", async () => {
    stubRunnerEnv({ jobKeys: "unit-tests" });

    await runAction();

    expect(readOutputs()).toEqual({ "unit-tests": "false" });
  });

  it("sends the runner context and a Bearer token to the service", async () => {
    let authorization: string | null = null;
    let body: unknown;
    server.overrideHandlers([
      () =>
        http.post(API_URL, async ({ request }) => {
          authorization = request.headers.get("authorization");
          body = await request.json();
          return HttpResponse.json(skipUnitTests);
        }),
    ]);
    stubRunnerEnv({ jobKeys: "unit-tests", token: "secret-token" });

    await runAction();

    expect(authorization).toBe("Bearer secret-token");
    expect(body).toMatchObject({
      repo: { host: "github.com", owner: "trunk-io", name: "example" },
      commitSha: "head-sha",
      baseSha: "base-sha",
      branch: "feature/x",
      prNumber: 42,
      runId: "7890123456",
      runAttempt: 2,
      triggeringActor: "octocat",
      eventName: "pull_request",
      workflowPath: ".github/workflows/pr.yaml",
      jobKeys: ["unit-tests"],
    });
  });

  it("sends the filter job's own identity from GITHUB_JOB and the job context", async () => {
    let body: unknown;
    server.overrideHandlers([
      () =>
        http.post(API_URL, async ({ request }) => {
          body = await request.json();
          return HttpResponse.json(skipUnitTests);
        }),
    ]);
    stubRunnerEnv({
      jobWorkflowRef:
        "trunk-io/example/.github/workflows/reusable-tests.yaml@refs/heads/main",
      jobWorkflowSha: "9fd89fd49ccc84094552b62860aa14089c88c4a4",
      jobCheckRunId: "135132011429",
    });
    vi.stubEnv("GITHUB_JOB", "inner_filter");

    await runAction();

    expect(body).toMatchObject({
      workflowPath: ".github/workflows/pr.yaml",
      filterJobKey: "inner_filter",
      jobWorkflowRef:
        "trunk-io/example/.github/workflows/reusable-tests.yaml@refs/heads/main",
      jobWorkflowSha: "9fd89fd49ccc84094552b62860aa14089c88c4a4",
      checkRunId: 135132011429,
    });
  });

  // @actions/github calls undici's own fetch, which msw cannot see.
  const withCheckRun = async (
    status: number,
    checkRun: unknown,
    run: () => Promise<void>,
  ): Promise<void> => {
    const original = getGlobalDispatcher();
    const github = new MockAgent();
    github.disableNetConnect();
    github
      .get("https://api.github.test")
      .intercept({
        path: "/repos/trunk-io/example/check-runs/135132011429",
        method: "GET",
      })
      .reply(status, JSON.stringify(checkRun), {
        headers: { "content-type": "application/json" },
      });
    setGlobalDispatcher(github);
    vi.stubEnv("INPUT_GITHUB-TOKEN", "gh-token");
    vi.stubEnv("GITHUB_API_URL", "https://api.github.test");
    try {
      await run();
    } finally {
      setGlobalDispatcher(original);
      await github.close();
    }
  };

  const fromCalledWorkflow = (): { body: () => unknown } => {
    let body: unknown;
    server.overrideHandlers([
      () =>
        http.post(API_URL, async ({ request }) => {
          body = await request.json();
          return HttpResponse.json(skipUnitTests);
        }),
    ]);
    stubRunnerEnv({
      jobWorkflowRef:
        "trunk-io/example/.github/workflows/reusable-tests.yaml@refs/heads/main",
      jobCheckRunId: "135132011429",
    });
    vi.stubEnv("GITHUB_JOB", "inner_filter");
    return { body: () => body };
  };

  it("sends the check run's name inside a called workflow", async () => {
    const captured = fromCalledWorkflow();

    await withCheckRun(
      200,
      { id: 135132011429, name: "Lint Suite / inner_filter" },
      runAction,
    );

    expect(captured.body()).toMatchObject({
      checkRunId: 135132011429,
      checkRunName: "Lint Suite / inner_filter",
    });
  });

  it("still asks for a plan, without the name, when the check run read fails", async () => {
    const captured = fromCalledWorkflow();

    await withCheckRun(
      403,
      { message: "Resource not accessible by integration" },
      runAction,
    );

    expect(readOutputs()).toEqual({ "unit-tests": "false" });
    expect(captured.body()).toMatchObject({ checkRunId: 135132011429 });
    expect(captured.body()).not.toHaveProperty("checkRunName");
  });

  it.each([
    { name: "empty, as on GitHub Enterprise Server", sha: "", runId: "" },
    { name: "malformed", sha: "main", runId: "check-run" },
  ])("leaves out job context that is $name", async ({ sha, runId }) => {
    let body: unknown;
    server.overrideHandlers([
      () =>
        http.post(API_URL, async ({ request }) => {
          body = await request.json();
          return HttpResponse.json(skipUnitTests);
        }),
    ]);
    stubRunnerEnv({ jobWorkflowSha: sha, jobCheckRunId: runId });
    vi.stubEnv("GITHUB_JOB", "");

    await runAction();

    expect(readOutputs()).toEqual({ "unit-tests": "false" });
    expect(body).not.toHaveProperty("filterJobKey");
    expect(body).not.toHaveProperty("jobWorkflowRef");
    expect(body).not.toHaveProperty("jobWorkflowSha");
    expect(body).not.toHaveProperty("checkRunId");
  });

  // @actions/github calls undici's own fetch, which msw cannot see.
  const withGitHub = async (
    status: number,
    files: unknown,
    run: () => Promise<void>,
  ): Promise<void> => {
    const original = getGlobalDispatcher();
    const github = new MockAgent();
    github.disableNetConnect();
    github
      .get("https://api.github.test")
      .intercept({
        path: /^\/repos\/trunk-io\/example\/pulls\/42\/files/,
        method: "GET",
      })
      .reply(status, JSON.stringify(files), {
        headers: { "content-type": "application/json" },
      });
    setGlobalDispatcher(github);
    writeFileSync(
      eventPath,
      JSON.stringify({
        pull_request: {
          ...PR_EVENT.pull_request,
          changed_files: 1,
          additions: 3,
          deletions: 1,
        },
      }),
    );
    vi.stubEnv("INPUT_GITHUB-TOKEN", "gh-token");
    vi.stubEnv("GITHUB_API_URL", "https://api.github.test");
    try {
      await run();
    } finally {
      setGlobalDispatcher(original);
      await github.close();
      writeFileSync(eventPath, JSON.stringify(PR_EVENT));
    }
  };

  const captureBody = (): { body: () => unknown } => {
    let body: unknown;
    server.overrideHandlers([
      () =>
        http.post(API_URL, async ({ request }) => {
          body = await request.json();
          return HttpResponse.json(skipUnitTests);
        }),
    ]);
    return { body: () => body };
  };

  it("sends the pull request's changed files when it can read them", async () => {
    const captured = captureBody();
    stubRunnerEnv({ jobKeys: "unit-tests" });

    await withGitHub(
      200,
      [{ filename: "a.ts", status: "modified", additions: 3, deletions: 1 }],
      runAction,
    );

    expect(captured.body()).toMatchObject({
      changedFiles: {
        base: "base-sha",
        totalFiles: 1,
        totalAdditions: 3,
        totalDeletions: 1,
        files: [
          { path: "a.ts", status: "modified", additions: 3, deletions: 1 },
        ],
      },
    });
  });

  // Omitted, never empty: an empty list reads as "nothing changed".
  it("still asks for a plan, without changed files, when GitHub fails", async () => {
    const captured = captureBody();
    stubRunnerEnv({ jobKeys: "unit-tests" });

    await withGitHub(500, { message: "boom" }, runAction);

    expect(captured.body()).toMatchObject({ commitSha: "head-sha" });
    expect(captured.body()).not.toHaveProperty("changedFiles");
    expect(readOutputs()).toEqual({ "unit-tests": "false" });
  });

  it("sends a default-branch push's base and changed files", async () => {
    const captured = captureBody();
    stubRunnerEnv({ jobKeys: "unit-tests" });
    vi.stubEnv("GITHUB_EVENT_NAME", "push");
    vi.stubEnv("GITHUB_HEAD_REF", "");
    vi.stubEnv("GITHUB_REF_NAME", "main");
    vi.stubEnv("INPUT_GITHUB-TOKEN", "gh-token");
    vi.stubEnv("GITHUB_API_URL", "https://api.github.test");
    const original = getGlobalDispatcher();
    const github = new MockAgent();
    github.disableNetConnect();
    github
      .get("https://api.github.test")
      .intercept({
        path: /^\/repos\/trunk-io\/example\/compare\/before-sha\.\.\.head-sha/,
        method: "GET",
      })
      .reply(
        200,
        JSON.stringify({
          base_commit: { sha: "before-sha" },
          files: [
            {
              filename: "a.ts",
              status: "modified",
              additions: 3,
              deletions: 1,
            },
          ],
        }),
        { headers: { "content-type": "application/json" } },
      );
    setGlobalDispatcher(github);
    writeFileSync(
      eventPath,
      JSON.stringify({
        ref: "refs/heads/main",
        before: "before-sha",
        repository: { default_branch: "main" },
      }),
    );
    try {
      await runAction();
    } finally {
      setGlobalDispatcher(original);
      await github.close();
      writeFileSync(eventPath, JSON.stringify(PR_EVENT));
    }

    expect(captured.body()).toMatchObject({
      commitSha: "head-sha",
      baseSha: "before-sha",
      branch: "main",
      prNumber: null,
      eventName: "push",
      changedFiles: {
        base: "before-sha",
        totalFiles: 1,
        files: [
          { path: "a.ts", status: "modified", additions: 3, deletions: 1 },
        ],
      },
    });
  });

  it.each([
    {
      label: "sends the open pull request of an unprotected work branch",
      pulls: {
        status: 200,
        body: [
          { number: 41921, head: { repo: { full_name: "trunk-io/example" } } },
        ],
      },
      protectedFlag: false,
      prNumber: 41921,
    },
    {
      label: "sends no pull request for a protected branch",
      pulls: {
        status: 200,
        body: [
          { number: 41921, head: { repo: { full_name: "trunk-io/example" } } },
        ],
      },
      protectedFlag: true,
      prNumber: null,
    },
    {
      label: "sends no pull request when the lookup fails",
      pulls: { status: 500, body: { message: "boom" } },
      protectedFlag: false,
      prNumber: null,
    },
  ])(
    "$label, with its base and changed files",
    async ({ pulls, protectedFlag, prNumber }) => {
      const captured = captureBody();
      stubRunnerEnv({ jobKeys: "unit-tests" });
      vi.stubEnv("GITHUB_EVENT_NAME", "push");
      vi.stubEnv("GITHUB_HEAD_REF", "");
      vi.stubEnv("GITHUB_REF_NAME", "feature/x");
      vi.stubEnv("INPUT_GITHUB-TOKEN", "gh-token");
      vi.stubEnv("GITHUB_API_URL", "https://api.github.test");
      // Not a git checkout, so the diff comes from the compare API.
      vi.stubEnv(
        "GITHUB_WORKSPACE",
        mkdtempSync(join(tmpdir(), "dci-push-pr-")),
      );
      const original = getGlobalDispatcher();
      const github = new MockAgent();
      github.disableNetConnect();
      const json = { headers: { "content-type": "application/json" } };
      const api = github.get("https://api.github.test");
      api
        .intercept({
          path: (path) => {
            const url = new URL(path, "https://api.github.test");
            return (
              url.pathname === "/repos/trunk-io/example/pulls" &&
              url.searchParams.get("head") === "trunk-io:feature/x"
            );
          },
          method: "GET",
        })
        .reply(pulls.status, JSON.stringify(pulls.body), json);
      api
        .intercept({
          path: (path) =>
            decodeURIComponent(path) ===
            "/repos/trunk-io/example/branches/feature/x",
          method: "GET",
        })
        .reply(
          200,
          JSON.stringify({ name: "feature/x", protected: protectedFlag }),
          json,
        );
      api
        .intercept({
          path: (path) =>
            decodeURIComponent(path).startsWith(
              "/repos/trunk-io/example/rules/branches/feature/x",
            ),
          method: "GET",
        })
        .reply(200, JSON.stringify([]), json);
      api
        .intercept({
          path: /^\/repos\/trunk-io\/example\/compare\/main\.\.\.head-sha/,
          method: "GET",
        })
        .reply(
          200,
          JSON.stringify({
            base_commit: { sha: "main-sha" },
            files: [
              {
                filename: "a.ts",
                status: "modified",
                additions: 3,
                deletions: 1,
              },
            ],
          }),
          json,
        );
      setGlobalDispatcher(github);
      writeFileSync(
        eventPath,
        JSON.stringify({
          ref: "refs/heads/feature/x",
          before: "before-sha",
          repository: { default_branch: "main" },
        }),
      );
      try {
        await runAction();
      } finally {
        setGlobalDispatcher(original);
        await github.close();
        writeFileSync(eventPath, JSON.stringify(PR_EVENT));
      }

      expect(captured.body()).toMatchObject({
        commitSha: "head-sha",
        baseSha: "main-sha",
        branch: "feature/x",
        prNumber,
        eventName: "push",
        changedFiles: {
          base: "main-sha",
          totalFiles: 1,
          files: [
            { path: "a.ts", status: "modified", additions: 3, deletions: 1 },
          ],
        },
      });
    },
  );

  it("fans out over the workflow when job-keys is unset", async () => {
    server.overrideHandlers([
      () =>
        http.post(API_URL, () =>
          HttpResponse.json({
            jobs: [
              { jobKey: "build_docs", run: true, summary: "Run", signals: [] },
              {
                jobKey: "e2e-chrome",
                run: false,
                summary: "Skip",
                signals: [],
              },
            ],
          }),
        ),
    ]);
    stubRunnerEnv();

    await runAction();

    expect(readOutputs()).toEqual({
      build_docs: "true",
      "e2e-chrome": "false",
    });
  });

  it("forwards ignore-signals to the service", async () => {
    let body: unknown;
    server.overrideHandlers([
      () =>
        http.post(API_URL, async ({ request }) => {
          body = await request.json();
          return HttpResponse.json(skipUnitTests);
        }),
    ]);
    stubRunnerEnv({
      jobKeys: "unit-tests",
      ignoreSignals: "estimated-cost, historical-pass-rate",
    });

    await runAction();

    expect(body).toMatchObject({
      ignoreSignals: ["estimated-cost", "historical-pass-rate"],
    });
  });

  const sendWith = async (impacts?: string): Promise<unknown> => {
    let body: unknown;
    server.overrideHandlers([
      () =>
        http.post(API_URL, async ({ request }) => {
          body = await request.json();
          return HttpResponse.json(skipUnitTests);
        }),
    ]);
    stubRunnerEnv({
      jobKeys: "unit-tests",
      ...(impacts === undefined ? {} : { impacts }),
    });
    await runAction();
    return body;
  };

  it("forwards every impact, in order", async () => {
    const body = await sendWith(
      JSON.stringify([
        { source: "tainted-packages", count: 734 },
        { source: "test-files", count: 0, all: false },
        { source: "targets", all: true },
      ]),
    );

    expect(body).toMatchObject({
      impacts: [
        { source: "tainted-packages", count: 734, all: false },
        { source: "test-files", count: 0, all: false },
        { source: "targets", all: true },
      ],
    });
  });

  it("forwards each job's matrix rows as the text written", async () => {
    let body: unknown;
    server.overrideHandlers([
      () =>
        http.post(API_URL, async ({ request }) => {
          body = await request.json();
          return HttpResponse.json(skipUnitTests);
        }),
    ]);
    // As GitHub renders `{"unit-tests": ${{ needs.plan.outputs.rows }}}`.
    const rows = '[{"py": 3.10, "shard": 1},{"py": 3.10, "shard": 2}]';
    stubRunnerEnv({
      jobKeys: "unit-tests",
      matrices: `{"unit-tests": ${rows}, "lint": []}`,
    });

    await runAction();

    expect(body).toMatchObject({ matrixRows: { "unit-tests": rows } });
    expect(body).not.toHaveProperty("matrixRowsOmitted");
  });

  it("sends no matrix rows when the input is unset", async () => {
    expect(await sendWith()).not.toHaveProperty("matrixRows");
  });

  it("sends no impacts when the input is unset", async () => {
    expect(await sendWith()).not.toHaveProperty("impacts");
  });

  it.each([
    {
      name: "a source that is not a slug",
      entry: { source: "Tainted", count: 1 },
      warning:
        "impacts[1]: source: must be lowercase letters, digits, '.', '_' or '-', at most 64 characters; dropping it.",
    },
    {
      name: "an entry with neither a count nor all",
      entry: { source: "test-files" },
      warning: "impacts[1]: needs a count unless all is true; dropping it.",
    },
    {
      name: "a count that is not a number",
      entry: { source: "test-files", count: "lots" },
      warning:
        "impacts[1]: count: Invalid input: expected number, received string; dropping it.",
    },
    {
      name: "an unknown key",
      entry: { source: "test-files", counts: 3 },
      warning: 'impacts[1]: Unrecognized key: "counts"; dropping it.',
    },
    {
      name: "a source listed twice",
      entry: { source: "tainted-packages", count: 2 },
      warning:
        "impacts: lists tainted-packages more than once; keeping the first.",
    },
  ])(
    "drops $name with a warning, keeps the rest, and still gates",
    async ({ entry, warning }) => {
      const body = await sendWith(
        JSON.stringify([{ source: "tainted-packages", count: 1 }, entry]),
      );

      expect(body).toMatchObject({
        impacts: [{ source: "tainted-packages", count: 1, all: false }],
      });
      expect(stdout()).toContain(warning);
      expect(readOutputs()).toEqual({ "unit-tests": "false" });
    },
  );

  it.each([
    {
      name: "input that is not JSON",
      impacts: "tainted-packages=734",
      warning: "impacts: not valid JSON; sending no impacts.",
    },
    {
      name: "a JSON value that is not a list",
      impacts: JSON.stringify({ source: "tainted-packages", count: 1 }),
      warning: "impacts: not a JSON list; sending no impacts.",
    },
  ])(
    "sends no impacts for $name, and still gates",
    async ({ impacts, warning }) => {
      const body = await sendWith(impacts);

      expect(body).not.toHaveProperty("impacts");
      expect(stdout()).toContain(warning);
      expect(readOutputs()).toEqual({ "unit-tests": "false" });
    },
  );

  it("sends at most 8 impacts", async () => {
    const body = await sendWith(
      JSON.stringify(
        Array.from({ length: 9 }, (_unused, index) => ({
          source: `s${String(index)}`,
          count: 1,
        })),
      ),
    );

    expect(body).toMatchObject({
      impacts: Array.from({ length: 8 }, (_unused, index) => ({
        source: `s${String(index)}`,
        count: 1,
        all: false,
      })),
    });
    expect(stdout()).toContain("impacts: more than 8 entries; dropping s8.");
  });

  // A signal this version predates is a normal state, not an error: the service
  // ships new signals before the vendored contract catches up.
  it("forwards an unrecognized ignore-signals value, and still gates", async () => {
    let body: unknown;
    server.overrideHandlers([
      () =>
        http.post(API_URL, async ({ request }) => {
          body = await request.json();
          return HttpResponse.json(skipUnitTests);
        }),
    ]);
    stubRunnerEnv({
      jobKeys: "unit-tests",
      ignoreSignals: "estimated-cost,a-signal-from-the-future",
      enableAnnotation: "true",
    });

    await runAction();

    expect(body).toMatchObject({
      ignoreSignals: ["estimated-cost", "a-signal-from-the-future"],
    });
    expect(readOutputs()).toEqual({ "unit-tests": "false" });
    expect(readFileSync(summaryPath, "utf8")).not.toContain("fail-open");
  });

  // The regression this file most needs to hold: an unrecognized signal `type`
  // used to fail the whole-response parse, so every job in the workflow lost its
  // verdict and the action failed open.
  it("honors verdicts when the service returns a signal it does not know", async () => {
    server.overrideHandlers([
      () =>
        http.post(API_URL, () =>
          HttpResponse.json({
            jobs: [
              {
                jobKey: "unit-tests",
                run: false,
                summary: "Skip — the future signal says so.",
                signals: [
                  {
                    type: "a-signal-from-the-future",
                    recommendation: "A_VOTE_FROM_THE_FUTURE",
                    message: "Invented by a service newer than this action.",
                    ignored: false,
                  },
                ],
              },
            ],
          }),
        ),
    ]);
    stubRunnerEnv({ jobKeys: "unit-tests", enableAnnotation: "true" });

    await runAction();

    expect(readOutputs()).toEqual({ "unit-tests": "false" });

    // Reported rather than dropped: it is what explains the verdict.
    const summary = readFileSync(summaryPath, "utf8");
    expect(summary).not.toContain("fail-open");
    expect(summary).toContain("a-signal-from-the-future");
    expect(summary).toContain("A_VOTE_FROM_THE_FUTURE");
  });

  it("defaults a job the service omits to 'true'", async () => {
    stubRunnerEnv({ jobKeys: "unit-tests,integration-tests" });

    await runAction();

    expect(readOutputs()).toEqual({
      "unit-tests": "false",
      "integration-tests": "true",
    });
  });

  it("fails open to 'true' for every scoped job when the service errors", async () => {
    server.overrideHandlers([
      () =>
        http.post(
          API_URL,
          () =>
            new HttpResponse(null, {
              status: 503,
              statusText: "Service Unavailable",
            }),
        ),
    ]);
    stubRunnerEnv({
      jobKeys: "unit-tests,integration-tests",
      enableAnnotation: "true",
    });

    await runAction();

    expect(readOutputs()).toEqual({
      "unit-tests": "true",
      "integration-tests": "true",
    });
    expect(readFileSync(summaryPath, "utf8")).toContain("fail-open");
  });

  it("fails open when the service exceeds the latency budget", async () => {
    server.overrideHandlers([
      () =>
        http.post(API_URL, async () => {
          await delay(200);
          return HttpResponse.json(skipUnitTests);
        }),
    ]);
    stubRunnerEnv({ jobKeys: "unit-tests", enableAnnotation: "true" });
    vi.stubEnv("TRUNK_DYNAMIC_CI_TIMEOUT_MS", "20");

    await runAction();

    expect(readOutputs()).toEqual({ "unit-tests": "true" });
    expect(readFileSync(summaryPath, "utf8")).toContain("latency budget");
  });

  it("fails open without failing the step when the token is missing", async () => {
    stubRunnerEnv({
      jobKeys: "unit-tests",
      omitToken: true,
      enableAnnotation: "true",
    });

    await expect(runAction()).resolves.toBeUndefined();

    expect(readOutputs()).toEqual({ "unit-tests": "true" });
    const summary = readFileSync(summaryPath, "utf8");
    expect(summary).toContain("fail-open");
    expect(summary).toContain("the token input is empty");
    expect(telemetryPosts).toEqual([]);
  });

  it("says a fork pull request has no token, and runs every job", async () => {
    writeFileSync(
      eventPath,
      JSON.stringify({
        pull_request: {
          ...PR_EVENT.pull_request,
          head: {
            ...PR_EVENT.pull_request.head,
            repo: { full_name: "someone/example" },
          },
        },
      }),
    );
    try {
      stubRunnerEnv({ jobKeys: "unit-tests", omitToken: true });

      await expect(runAction()).resolves.toBeUndefined();

      expect(readOutputs()).toEqual({ "unit-tests": "true" });
      expect(stdout()).toContain("this pull request comes from a fork");
      expect(telemetryPosts).toEqual([]);
    } finally {
      writeFileSync(eventPath, JSON.stringify(PR_EVENT));
    }
  });

  it("does not call a same-repository pull request with no token a fork", async () => {
    writeFileSync(
      eventPath,
      JSON.stringify({
        pull_request: {
          ...PR_EVENT.pull_request,
          head: {
            ...PR_EVENT.pull_request.head,
            repo: { full_name: "trunk-io/example" },
          },
        },
      }),
    );
    try {
      stubRunnerEnv({ jobKeys: "unit-tests", omitToken: true });

      await runAction();

      const logs = stdout();
      expect(logs).toContain("the token input is empty");
      expect(logs).not.toContain("comes from a fork");
    } finally {
      writeFileSync(eventPath, JSON.stringify(PR_EVENT));
    }
  });

  it("writes a per-job summary table that omits ABSTAIN signals", async () => {
    stubRunnerEnv({ jobKeys: "unit-tests", enableAnnotation: "true" });

    await runAction();

    const summary = readFileSync(summaryPath, "utf8");
    expect(summary).toContain("unit-tests");
    expect(summary).toContain("⏭️ SKIP");
    expect(summary).toContain("historical-pass-rate");
    expect(summary).not.toContain("ABSTAIN");
  });

  describe("plan telemetry", () => {
    it("reports a served plan as a success carrying no reason", async () => {
      stubRunnerEnv({ jobKeys: "unit-tests" });

      await runAction();

      expect(telemetryPosts).toHaveLength(1);
      const decoded = decodeTelemetry(telemetryPosts[0] ?? new Uint8Array());
      expect(decoded).toMatchObject({
        status: PLAN_STATUS.success,
        reason: PLAN_REASON.none,
        attempts: 1,
        changedFilesSource: PLAN_INPUT_SOURCE.none,
        workflowFileShaSource: PLAN_INPUT_SOURCE.none,
      });
      // Sent as a `google.protobuf.Duration`, so it has to survive the seconds/nanos
      // split rather than arriving as a raw millisecond count.
      expect(Number.isInteger(decoded.durationMs)).toBe(true);
      expect(decoded.durationMs).toBeGreaterThanOrEqual(0);
    });

    it.each([
      ["a tag", "v1", "github/v1"],
      ["a branch", "main", "github/main"],
      [
        "a pinned sha, cut to 7",
        "c2d139612d7055e073c96388c9cf4d3ae40375e9",
        "github/c2d1396",
      ],
      ["no ref", "", "github/unknown"],
    ])(
      "labels its version as github/<ref> for %s",
      async (_name, ref, label) => {
        stubRunnerEnv({ jobKeys: "unit-tests" });
        vi.stubEnv("INPUT_GH-ACTION-REF", ref);

        await runAction();

        expect(
          decodeTelemetry(telemetryPosts[0] ?? new Uint8Array()).actionVersion,
        ).toBe(label);
      },
    );

    it("reports a fail-open with the failure class that caused it", async () => {
      server.overrideHandlers([
        () => http.post(API_URL, () => new HttpResponse(null, { status: 503 })),
        () =>
          http.post(TELEMETRY_URL, async ({ request: received }) => {
            telemetryPosts.push(new Uint8Array(await received.arrayBuffer()));
            return new HttpResponse(null, { status: 200 });
          }),
      ]);
      stubRunnerEnv({ jobKeys: "unit-tests" });

      await runAction();

      expect(readOutputs()).toEqual({ "unit-tests": "true" });
      expect(
        decodeTelemetry(telemetryPosts[0] ?? new Uint8Array()),
      ).toMatchObject({
        status: PLAN_STATUS.failed,
        reason: PLAN_REASON.httpServerError,
      });
    });

    it("sends a v2 API key's report to public-api as OTLP, not to trunk1", async () => {
      const v2Posts: { authorization: string | null; body: unknown }[] = [];
      server.overrideHandlers([
        () => http.post(API_URL, () => HttpResponse.json(skipUnitTests)),
        () =>
          http.post(TELEMETRY_URL, async ({ request: received }) => {
            telemetryPosts.push(new Uint8Array(await received.arrayBuffer()));
            return new HttpResponse(null, { status: 200 });
          }),
        () =>
          http.post(TELEMETRY_V2_URL, async ({ request: received }) => {
            v2Posts.push({
              authorization: received.headers.get("authorization"),
              body: await received.json(),
            });
            return HttpResponse.json({});
          }),
      ]);
      stubRunnerEnv({ jobKeys: "unit-tests", token: "trunk_v2_AbC123" });

      await runAction();

      expect({
        v1Posts: telemetryPosts.length,
        authorizations: v2Posts.map((post) => post.authorization),
        resources: v2Posts.map(
          (post) =>
            (
              post.body as {
                resourceMetrics: { resource: { attributes: unknown[] } }[];
              }
            ).resourceMetrics[0]?.resource.attributes,
        ),
        outputs: readOutputs(),
      }).toEqual({
        v1Posts: 0,
        authorizations: ["Bearer trunk_v2_AbC123"],
        resources: [
          [
            {
              key: "service.name",
              value: { stringValue: "trunk-dynamic-ci" },
            },
            {
              key: "service.version",
              value: { stringValue: "github/unknown" },
            },
            {
              key: "deployment.environment.name",
              value: { stringValue: "staging" },
            },
          ],
        ],
        outputs: { "unit-tests": "false" },
      });
    });

    it.each([
      {
        name: "a 500",
        answer: () => new HttpResponse(null, { status: 500 }),
        calls: 3,
      },
      {
        name: "a 401",
        answer: () => new HttpResponse(null, { status: 401 }),
        calls: 1,
      },
      {
        name: "a dropped connection",
        answer: () => HttpResponse.error(),
        calls: 3,
      },
      {
        name: "no answer",
        answer: async () => {
          await delay("infinite");
          return new HttpResponse(null, { status: 200 });
        },
        calls: 3,
      },
    ])(
      "keeps the verdict and passes the step when trunk2's telemetry gives $name",
      async ({ answer, calls }) => {
        let received = 0;
        server.overrideHandlers([
          () => http.post(API_URL, () => HttpResponse.json(skipUnitTests)),
          () =>
            http.post(TELEMETRY_V2_URL, () => {
              received += 1;
              return answer();
            }),
        ]);
        stubRunnerEnv({ jobKeys: "unit-tests", token: "trunk_v2_AbC123" });
        vi.stubEnv("TRUNK_DYNAMIC_CI_BACKOFF_START_MS", "1");
        const startedAt = Date.now();

        await expect(runAction()).resolves.toBeUndefined();

        expect({
          outputs: readOutputs(),
          received,
          exitCode: process.exitCode,
          errors: stdout().includes("::error"),
          withinBudget: Date.now() - startedAt < 10_000,
        }).toEqual({
          outputs: { "unit-tests": "false" },
          received: calls,
          exitCode: undefined,
          errors: false,
          withinBudget: true,
        });
      },
    );

    it("fails open and passes the step when the address is not a URL", async () => {
      stubRunnerEnv({ jobKeys: "unit-tests", token: "trunk_v2_AbC123" });
      vi.stubEnv("TRUNK_PUBLIC_API_ADDRESS", "not a url");
      vi.stubEnv("TRUNK_DYNAMIC_CI_BACKOFF_START_MS", "1");

      await expect(runAction()).resolves.toBeUndefined();

      expect({ outputs: readOutputs(), exitCode: process.exitCode }).toEqual({
        outputs: { "unit-tests": "true" },
        exitCode: undefined,
      });
    });

    // The lane is fire-and-forget: it runs after the verdict is set, and a telemetry
    // outage must not change a single output or fail the step.
    it("leaves outputs untouched when telemetry itself fails", async () => {
      server.overrideHandlers([
        () => http.post(API_URL, () => HttpResponse.json(skipUnitTests)),
        () =>
          http.post(
            TELEMETRY_URL,
            () => new HttpResponse(null, { status: 500 }),
          ),
      ]);
      stubRunnerEnv({ jobKeys: "unit-tests" });

      await expect(runAction()).resolves.toBeUndefined();
      expect(readOutputs()).toEqual({ "unit-tests": "false" });
    });
  });
  // Asserted on stdout: an annotation and a log line are both workflow output,
  // and the `::notice`/`::warning` prefix is all that separates them.
  describe("annotations", () => {
    it("writes nothing to the run page by default, and still logs", async () => {
      stubRunnerEnv({ jobKeys: "unit-tests" });
      await runAction();

      const written = stdout();
      expect(written).toContain(
        "unit-tests: SKIP — Skip — 99% historical pass rate and no impacted files.",
      );
      expect(written).not.toContain("::notice");
      expect(written).not.toContain("::warning");
      // The job summary is the run page too, and it is the whole verdict table.
      expect(readFileSync(summaryPath, "utf8")).toBe("");
    });

    it("posts the verdict when enable-annotation is true", async () => {
      stubRunnerEnv({ jobKeys: "unit-tests", enableAnnotation: "true" });
      await runAction();

      expect(stdout()).toContain(
        "::notice title=Trunk Dynamic CI Filter::unit-tests: SKIP — Skip — 99%25 historical pass rate and no impacted files.",
      );
    });

    // The regression: only `report.ts` was gated at first, so a job the service
    // omitted still annotated on the default path.
    it("does not annotate a job the service left out of the plan", async () => {
      stubRunnerEnv({ jobKeys: "unit-tests,integration-tests" });
      await runAction();

      const written = stdout();
      expect(written).toContain(
        'No verdict returned for job "integration-tests"; defaulting to run.',
      );
      expect(written).not.toContain("::warning");
      expect(readOutputs()).toEqual({
        "unit-tests": "false",
        "integration-tests": "true",
      });
    });

    it("does not annotate an unrecognized ignore-signals value", async () => {
      stubRunnerEnv({
        jobKeys: "unit-tests",
        ignoreSignals: "a-signal-from-the-future",
      });
      await runAction();

      const written = stdout();
      expect(written).toContain("a-signal-from-the-future");
      expect(written).not.toContain("::warning");
    });

    it("logs a fail-open reason without annotating it", async () => {
      server.overrideHandlers([
        () => http.post(API_URL, () => new HttpResponse(null, { status: 503 })),
        () =>
          http.post(TELEMETRY_URL, async ({ request: received }) => {
            telemetryPosts.push(new Uint8Array(await received.arrayBuffer()));
            return new HttpResponse(null, { status: 200 });
          }),
      ]);
      stubRunnerEnv({ jobKeys: "unit-tests" });
      await runAction();

      const written = stdout();
      expect(written).toContain("Trunk Dynamic CI Filter failed open");
      expect(written).not.toContain("::warning");
      expect(readOutputs()).toEqual({ "unit-tests": "true" });
      expect(readFileSync(summaryPath, "utf8")).toBe("");
    });
  });
});
