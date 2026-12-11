# Contributing to dynamic-ci-filter

## Prerequisites

- **Node.js** 24 or higher
- **pnpm**

```bash
pnpm install
```

## Layout

| Path                       | What it is                                                            |
| -------------------------- | --------------------------------------------------------------------- |
| `action.yaml`              | The action manifest. Declares inputs and points at the bundle.        |
| `src/index.ts`             | Entry point. Calls `runAction` and nothing else.                      |
| `src/main.ts`              | Orchestration: read inputs → request verdicts → set outputs → report. |
| `src/inputs.ts`            | Action inputs, including `ignore-signals` validation.                 |
| `src/context.ts`           | Builds the request from the runner env and the event payload.         |
| `src/push-diff.ts`         | The base commit and changed files of a `push` run.                    |
| `src/push-pull-request.ts` | The open pull request of a `push` run.                                |
| `src/config.ts`            | Endpoint and timeout resolution.                                      |
| `src/api.ts`               | The outbound HTTP call, its retries, and response validation.         |
| `src/outcome.ts`           | Maps a plan or a failure to the telemetry `(status, reason)` pair.    |
| `src/telemetry/`           | Fire-and-forget plan telemetry, and its wire contract.                |
| `src/outputs.ts`           | Job-name normalization and `core.setOutput` calls.                    |
| `src/report.ts`            | Log lines, plus the gated annotations and job summary.                |
| `src/schema/`              | The published contract. **Synced — see below.**                       |
| `src/__tests__/`           | Tests, with shared fixtures in `__fixtures__/` beside them.           |
| `dist/index.js`            | Committed bundle. Generated; never edit by hand.                      |

## Build

The action runs `dist/index.js` on the runner and never installs dependencies, so the
bundle is a committed build artifact:

```bash
pnpm build      # esbuild → dist/index.js (+ dist/package.json)
pnpm watch      # rebuild on change
```

`dist/package.json` pins the directory to `type: commonjs`. The bundle is CommonJS
but this package is `type: module`, so without it Node reads `dist/index.js` as ESM
and the action dies on its first `require`. `pnpm build` writes it for you.

CI fails a PR whose `dist/index.js` does not match a fresh build, so **build and
commit the bundle with your source change.** The `build-pre-commit` Trunk action does
this automatically on commit.

## Test

```bash
pnpm test        # vitest
pnpm typecheck   # tsc --noEmit
pnpm lint        # eslint
```

Tests are `*.vitest.ts` files under `src/__tests__/`:

- `action.vitest.ts` drives the real entry point end to end. It sets the `INPUT_*` and
  `GITHUB_*` variables a runner would set, points `GITHUB_OUTPUT` and
  `GITHUB_STEP_SUMMARY` at temp files, mocks the service with
  [msw](https://mswjs.io/), and then asserts on what the action actually wrote. This
  is where fail-open behavior is covered — prefer adding cases here.
- The others are unit tests for a single module.

Note that `core.summary` caches its resolved file path on first write, so the
end-to-end tests share one summary file and truncate it between cases rather than
using a fresh path per test. They also capture `process.stdout` for the whole file:
they drive the real `@actions/core`, so an uncaptured `::notice`/`::warning` becomes
an annotation on this repo's own CI run.

`pnpm test` also writes `junit.xml`, which CI uploads to Trunk Flaky Tests. Test
failures do not fail the test step directly — the uploader re-fails the job via
`previous-step-outcome`, so that quarantined failures can pass while real ones do not.

## Retries

`src/api.ts` retries a failed attempt with exponential backoff (full jitter). Two
knobs, both env vars so a bad day can be handled without cutting a release:

| Env var                             | Default | Meaning                                      |
| ----------------------------------- | ------- | -------------------------------------------- |
| `TRUNK_DYNAMIC_CI_TIMEOUT_MS`       | `30000` | **Per attempt**, not a total budget.         |
| `TRUNK_DYNAMIC_CI_MAX_ATTEMPTS`     | `3`     | Total attempts, not retries. Clamped to 1–3. |
| `TRUNK_DYNAMIC_CI_BACKOFF_START_MS` | `1000`  | Backoff base. Exists for tests.              |

Because the timeout is per attempt, a fully unreachable API costs up to
`timeout x attempts` plus backoff **per job** — about 100s at the defaults — and every
job in every enabled repo pays it at once. Drop `TRUNK_DYNAMIC_CI_MAX_ATTEMPTS` to `1`
to cut that. **A 4xx is retried too**, so a wrong or revoked token spends the full
budget on every job; that is deliberate.

A schema-validation failure is **not** retried: the two sides disagree about the wire
shape, which is deterministic and clears only on a deploy, so a retry spends the whole
budget to receive the identical bytes. `retry.vitest.ts` asserts the request _count_,
which is the only thing that catches a regression here — the throw looks identical.

## Telemetry

Each run reports the plan's outcome to Trunk, for error and load tracking. It is
fire-and-forget — sent after the verdict is set, failures swallowed to `core.debug`,
short-deadlined — so it can never change an output or fail the step. Set
`TRUNK_DISABLE_TELEMETRY=true` to turn it off.

The token picks the lane. A v2 API key (`trunk_v2_…`) sends OTLP JSON metrics
(`src/telemetry/otlp.ts`) to `<TRUNK_PUBLIC_API_ADDRESS>/v2/telemetry/v1/metrics` with
`Authorization: Bearer`, because trunk1's telemetry service refuses a v2 key. Any other
token sends the `PlanRequestMetrics` protobuf to trunk1 at `telemetry.<api-host>` with
`x-api-token`. trunk2's route rejects a point whose metric name, unit, buckets or shape it
does not list, and records a label value it does not list as `other`; this action never sees
either, since the answer is a 200. `src/__tests__/__fixtures__/plan-metrics.json` is a copy of
the body trunk2's tests read, and the two must stay equal. The OTLP body carries no repository
(trunk2 records no `repo` label). Unlike trunk1's separate telemetry host, the v2 lane shares
the plan call's gateway, so an outage of that gateway loses its own report too.

`src/telemetry/protos.ts` defines the message with protobufjs reflection rather than
generated code, copying the analytics-uploader: protoc's output needs regex surgery to
become ESM, and protobufjs's `load` uses `XMLHttpRequest`, absent on a runner.

Values that become metric labels (the action ref, the reason) are kept low-cardinality
here and bounded again server-side.

## Running locally

Via [`@github/local-action`](https://github.com/github/local-action): copy
`.env.example` to `.env`, set a real `INPUT_TOKEN`, then:

```bash
pnpm local-action
```

## The synced schema

`src/schema/dynamic-ci-contract.json` is Trunk's **published** OpenAPI contract for
`POST /v2/dynamic-ci/generate-plan`, projected out of its API document. **Trunk's
monorepo is the source of truth; do not hand-edit it here.** A local edit gets
overwritten on the next sync, and until then it silently disagrees with the API.

`src/schema/contract.d.ts` is generated from it by `pnpm generate:schema`
(`openapi-typescript`) and committed; CI regenerates and diffs it. Neither file is
imported directly — [`src/compat.ts`](src/compat.ts) is the contract as the action
uses it, and widens the two display-only signal enums to plain strings so an
additive change upstream is not a whole-response parse failure. Widen there, never
in `src/schema`, which stays an exact mirror of what Trunk publishes.

`compat.ts` asserts, at the type level and in **both** directions, that its schema
matches the contract with exactly that widening applied — so a field added or
dropped upstream is a `pnpm typecheck` failure on the sync PR rather than a value
silently stripped at parse time.

To change the contract: change it upstream. The sync regenerates this copy and the
bundle in the same commit and opens a pull request here.

## Releases

1. Draft a new release on GitHub with a new tag (e.g. `v1.2.3`) and generate notes.
2. Once you have verified it works, run the **Update moving tag release version** workflow
   (`.github/workflows/release.yml`) with that tag as `target` and `v1` as
   `major_version`. It force-moves the major-version tag so consumers pinning `@v1`
   pick up the release.
