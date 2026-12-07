import * as core from "@actions/core";
import { warn } from "./annotations";
import { RecommendationError, requestRecommendations } from "./api";
import { resolveApiUrl, resolveMaxAttempts, resolveTimeoutMs } from "./config";
import type { ChangedFilesSource } from "./changed-files";
import { buildRequest, isForkPullRequest, parseRepo } from "./context";
import { applyAnnotationSetting, readInputs, readJobKeys } from "./inputs";
import { outcomeForError, outcomeForResponse } from "./outcome";
import { setFailOpenOutputs, setOutputs } from "./outputs";
import { reportFailOpen, reportRecommendations } from "./report";
import { PLAN_REASON, PLAN_STATUS } from "./telemetry/protos";
import { actionUserAgent, sendPlanTelemetry } from "./telemetry";

const INPUT_SOURCE_LABEL = {
  checkout: "the checkout",
  api: "the GitHub API",
} as const satisfies Record<ChangedFilesSource, string>;

const failOpen = async (jobKeys: string[], reason: string): Promise<void> => {
  setFailOpenOutputs(jobKeys);
  await reportFailOpen(jobKeys, reason);
};

const missingTokenReason = (): string =>
  isForkPullRequest()
    ? "this pull request comes from a fork. GitHub does not give repository secrets to workflows that run for a fork's pull request, so there is no token to send, and Dynamic CI does not decide jobs for fork pull requests."
    : "the token input is empty. Set it to a Trunk API key with the Generate Dynamic CI plans permission, for example from a TRUNK_API_TOKEN repository secret. Create one at https://app.trunk.io/settings/developer/api-tokens.";

export const run = async (): Promise<void> => {
  if (core.getInput("token") === "") {
    applyAnnotationSetting();
    await failOpen(readJobKeys(), missingTokenReason());
    return;
  }
  const inputs = readInputs();
  const { request, changedFilesSource, workflowFileShaSource } =
    await buildRequest(inputs);

  const apiUrl = resolveApiUrl();
  const timeoutMs = resolveTimeoutMs();
  const maxAttempts = resolveMaxAttempts();
  // An empty `jobKeys` is fan-out mode: the service enumerates the whole workflow.
  const scope =
    request.jobKeys.length > 0
      ? request.jobKeys.join(", ")
      : `all jobs in workflow "${request.workflowPath}"`;
  core.info(`Requesting recommendations from ${apiUrl} for: ${scope}`);
  if (request.changedFiles === undefined || changedFilesSource === undefined) {
    core.info("Changed files: not sent; Trunk will fetch the diff.");
  } else {
    core.info(
      `Changed files: ${String(request.changedFiles.totalFiles)} from ${INPUT_SOURCE_LABEL[changedFilesSource]}.`,
    );
  }

  core.info(
    workflowFileShaSource === undefined
      ? "Workflow file sha: not found, so matrix jobs are decided as a whole."
      : `Workflow file sha: ${request.workflowFileSha ?? ""} from ${INPUT_SOURCE_LABEL[workflowFileShaSource]}.`,
  );

  const requestInputs = {
    changedFiles: changedFilesSource,
    workflowFileSha: workflowFileShaSource,
  };
  const startedAt = Date.now();
  try {
    const result = await requestRecommendations({
      url: apiUrl,
      token: inputs.token,
      body: request,
      userAgent: actionUserAgent(inputs.actionRef),
      timeoutMs,
      maxAttempts,
    });
    setOutputs(result.response, request.jobKeys);
    await reportRecommendations(result.response);
    await sendPlanTelemetry({
      token: inputs.token,
      actionRef: inputs.actionRef,
      repo: request.repo,
      outcome: outcomeForResponse(result.response),
      attempts: result.attempts,
      durationMs: Date.now() - startedAt,
      jobCount: result.response.jobs.length,
      inputs: requestInputs,
    });
  } catch (error) {
    await failOpen(
      request.jobKeys,
      error instanceof Error ? error.message : String(error),
    );
    await sendPlanTelemetry({
      token: inputs.token,
      actionRef: inputs.actionRef,
      repo: request.repo,
      outcome: outcomeForError(error),
      attempts:
        error instanceof RecommendationError ? (error.attempts ?? 0) : 0,
      durationMs: Date.now() - startedAt,
      jobCount: 0,
      inputs: requestInputs,
    });
  }
};

// Never calls core.setFailed: failing the step would defeat the fail-open guarantee.
export const runAction = async (): Promise<void> => {
  try {
    await run();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    // Applied on its own: `readInputs` may be what threw.
    applyAnnotationSetting();
    warn(
      `Trunk Dynamic CI Filter failed open due to an unexpected error: ${reason}`,
    );
    try {
      await failOpen([], reason);
    } catch {
      // Reporting itself failed; the outputs are already absent, which means run.
    }
    // Re-read the inputs: run() may have thrown before reading them, and this is the
    // failure mode least visible any other way.
    try {
      const inputs = readInputs();
      await sendPlanTelemetry({
        token: inputs.token,
        actionRef: inputs.actionRef,
        repo: parseRepo(),
        outcome: { status: PLAN_STATUS.failed, reason: PLAN_REASON.internal },
        attempts: 0,
        durationMs: 0,
        jobCount: 0,
      });
    } catch {
      // Nothing left to report with.
    }
  }
};
