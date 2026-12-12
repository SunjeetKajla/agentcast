import { describe, expect, it } from "vitest";
import { launchRecorderBrowser } from "../browser";
import { UNSTRETCH_SCRIPT } from "../unstretch";
import { snapshotOutcome, verifyOutcome } from "./outcome";
import type { Step } from "@agentcast/shared";

describe.skipIf(process.env.AGENTCAST_BROWSER_TESTS !== "1")("pages as agents and the recorder see them", () => {
  it("accepts a player button named differently from what the agent expected", async () => {
    const session = await launchRecorderBrowser({ deviceScaleFactor: 1 });
    try {
      await session.page.setContent(`<button aria-label="Pause">x</button>`);
      const before = await snapshotOutcome(session.page);
      const step: Step = { id: "s1", action: "click", expect: [{ type: "element", role: "button", name: "Pause video" }] };
      await expect(verifyOutcome(session.page, step, before, { timeoutMs: 800 })).resolves.toBeTruthy();
      const wrong: Step = { id: "s2", action: "click", expect: [{ type: "element", role: "button", name: "Delete video" }] };
      await expect(verifyOutcome(session.page, wrong, before, { timeoutMs: 400 })).rejects.toThrow();
    } finally {
      await session.close();
    }
  });

  it("brings content back when a helper stretches the document", async () => {
    const session = await launchRecorderBrowser({ deviceScaleFactor: 1 });
    try {
      await session.page.setContent(`<main style="display:flex;justify-content:center"><div><h1 id="h">Hello</h1><div style="width:4000px;height:1px"></div></div></main>`);
      await session.page.evaluate(UNSTRETCH_SCRIPT);
      await session.page.waitForFunction(() => document.getElementById("agentcast-unstretch"));
      const width = await session.page.evaluate(() => document.querySelector("main")!.getBoundingClientRect().width);
      expect(width).toBeLessThanOrEqual(await session.page.evaluate(() => innerWidth));
    } finally {
      await session.close();
    }
  });
});
