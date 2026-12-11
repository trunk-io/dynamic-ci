// The answer key for .github/workflows/matrix-example-caller-matrix.yaml: every
// variation of the calling job's matrix, and the check runs GitHub gives it.
// The workflow's Plan job writes exactly these values as its rows.
//
// The matrix is on the job that calls the reusable workflow, so each variation
// runs the whole called workflow and reports one check run per called job:
// "<variation's name> / <called job's name>", and one more level for the job
// that calls a further reusable workflow.
import type { Fixture, Leg } from "../fixtures.ts";

const variation = (name: string, browser: string, viewport: string): Leg => ({
  values: { name, browser, viewport },
  name,
  checks: [
    `${name} / ${browser} tests (${viewport})`,
    `${name} / ${browser} report / Upload ${viewport} results`,
  ],
});

export const FIXTURES: Fixture[] = [
  {
    key: "e2e",
    shape: "runtime include on a job that calls a reusable workflow",
    shows:
      "a calling job with its own runtime matrix, decided per variation; each variation reports '<name> / <called job>', and '<name> / <called job> / <job>' two levels down",
    prefix: "e2e-",
    wiring: "include",
    legs: [
      variation("e2e-chromium-desktop", "chromium", "desktop"),
      variation("e2e-chromium-mobile", "chromium", "mobile"),
      variation("e2e-firefox-desktop", "firefox", "desktop"),
      variation("e2e-webkit-desktop", "webkit", "desktop"),
      variation("e2e-webkit-mobile", "webkit", "mobile"),
    ],
    // Decided on browser and viewport: both webkit variations are skipped.
    prune: [{ browser: "webkit" }],
    // Not yet observed: by analogy with a job named only by an expression,
    // whose skipped check is the expression's bare body.
    skippedName: "matrix.name",
  },
];
