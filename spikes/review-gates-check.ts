/** UI-only regression check against a running web build; local fixtures, no model calls. */
import assert from "node:assert/strict";
import { join } from "node:path";
import { chromium } from "playwright-core";
import {
  Job,
  JobEvent,
  FlowsFile,
  ProductionReview,
  PreviewQuality,
  jobPaths,
  type GateName,
} from "@agentcast/shared";
import {
  FIXTURES_DIR,
  FIXTURE_JOB_DIR,
  readArtifact,
} from "@agentcast/shared/node";

const base = process.env.AGENTCAST_UI_TEST_URL ?? "http://127.0.0.1:3000";
const fixture = await readArtifact(join(FIXTURES_DIR, "job-state.json"), Job);
const flows = await readArtifact(
  join(FIXTURE_JOB_DIR, jobPaths.flows),
  FlowsFile,
);
flows.flows[0]!.rehearsal = {
  ok: false,
  reason: "Step s2: expected result not verified.",
};
flows.flows[0]!.selected = false;
const coverage = ProductionReview.parse({
  schemaVersion: 1,
  selected: ["one", "two"],
  recorded: ["one"],
  missing: ["two"],
  seconds: 8,
  limited: true,
  message: "Only one of two selected flows recorded. Review the reduced scope.",
});
const quality = PreviewQuality.parse({
  schemaVersion: 1,
  passed: false,
  stillShare: 0.4,
  reasons: ["Still time is 40%; target is at most 10%."],
});
const browser = await chromium.launch({ channel: "chrome" });
try {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 1000 },
  });
  for (const gate of [
    "gate-flows",
    "gate-script",
    "gate-preview",
  ] as GateName[]) {
    const job = Job.parse({
      ...fixture,
      id: "review-fixture",
      status: "waiting",
    });
    for (const stage of Object.keys(job.stages) as (keyof typeof job.stages)[])
      job.stages[stage].status = "done";
    job.stages[gate].status = "waiting";
    const artifacts = [
      jobPaths.flows,
      jobPaths.storyboard,
      jobPaths.script("en"),
      jobPaths.productionReview,
      jobPaths.previewQuality,
      jobPaths.preview,
    ];
    const events = artifacts.map((path, i) =>
      JobEvent.parse({
        type: "artifact",
        jobId: job.id,
        seq: i + 1,
        at: new Date().toISOString(),
        stage: "script",
        path,
      }),
    );
    await page.unrouteAll();
    await page.route("**/api/jobs/review-fixture**", async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith("/events"))
        return route.fulfill({
          contentType: "text/event-stream",
          body: events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""),
        });
      if (!path.includes("/files/")) return route.fulfill({ json: job });
      const rel = decodeURIComponent(path.split("/files/")[1]!);
      const data =
        rel === jobPaths.flows
          ? flows
          : rel === jobPaths.productionReview
            ? coverage
            : rel === jobPaths.previewQuality
              ? quality
              : undefined;
      if (data) return route.fulfill({ json: data });
      try {
        return await route.fulfill({ path: join(FIXTURE_JOB_DIR, rel) });
      } catch {
        return route.fulfill({ status: 404, body: "fixture absent" });
      }
    });
    await page.goto(`${base}/jobs/review-fixture`);
    if (gate === "gate-flows") {
      const row = page
        .locator(".rv-item")
        .filter({ hasText: "needs repair before filming" });
      await row.waitFor();
      assert.equal(await row.getByText(/judge score/).count(), 0);
      assert.equal(await row.getByRole("checkbox").isDisabled(), true);
      await row.getByText("Why this flow is unavailable").click();
      assert.match(await row.innerText(), /Step s2/);
    } else {
      const button = page.getByRole("button", {
        name:
          gate === "gate-script" ? "Approve the script" : "Approve and render",
      });
      await button.waitFor();
      assert.equal(await button.isDisabled(), true);
      await page
        .getByRole("checkbox", {
          name:
            gate === "gate-script"
              ? /I approve a focused demo/
              : /Render this preview despite/,
        })
        .check();
      assert.equal(await button.isEnabled(), true);
    }
    await page.screenshot({
      path: `/tmp/agentcast-${gate}-check.png`,
      fullPage: true,
    });
    console.log(`${gate}: passed`);
  }
} finally {
  await browser.close();
}
