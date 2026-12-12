import { mkdtemp, rm, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { launchExplorationChrome } from "./chrome.ts";
import { createServer } from "node:http";

it.runIf(process.env.AGENTCAST_TEST_EXPLORATION_GPU === "1").each([
  { stealth: undefined, userAgent: undefined },
  { stealth: true, userAgent: "AgentCastCustom/1.0" },
  { stealth: false, userAgent: undefined },
])(
  "applies exploration stealth=$stealth to the initial tab and new tabs, preserving UA=$userAgent",
  async ({ stealth, userAgent }) => {
    const root = await mkdtemp(join(tmpdir(), "agentcast-explore-stealth-"));
    const server = createServer((req, res) => {
      res.setHeader("content-type", "text/html");
      res.end(
        `<h1>Local browser fixture</h1><script>window.initialWebdriver=navigator.webdriver;window.requestUserAgent=${JSON.stringify(req.headers["user-agent"])}</script><button onclick="window.open('/popup')">Open fixture</button>`,
      );
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
    let context:
      | Awaited<ReturnType<typeof launchExplorationChrome>>["context"]
      | undefined;
    try {
      ({ context } = await launchExplorationChrome(join(root, "profile"), {
        stealth,
        gpu: "cpu",
        contextOptions: { ...(userAgent ? { userAgent } : {}) },
      }));
      const initial = context.pages()[0]!;
      await initial.goto(url);
      const tab = await context.newPage();
      await tab.goto(url);
      const popupPromise = initial.waitForEvent("popup");
      await initial.getByRole("button").click();
      const popup = await popupPromise;
      await popup.waitForLoadState();
      for (const [label, page] of [
        ["initial", initial],
        ["new tab", tab],
        ["popup", popup],
      ] as const) {
        const facts = await page.evaluate(() => ({
          webdriver: navigator.webdriver,
          initial: (window as any).initialWebdriver,
          ua: navigator.userAgent,
          header: (window as any).requestUserAgent,
          gpu: (() => {
            const gl = document.createElement("canvas").getContext("webgl");
            const ext = gl?.getExtension("WEBGL_debug_renderer_info");
            return ext
              ? String(gl!.getParameter(ext.UNMASKED_RENDERER_WEBGL))
              : "";
          })(),
        }));
        if (stealth === false) {
          expect(facts.webdriver).toBe(true);
          expect(facts.initial).toBe(true);
        } else {
          expect(facts.webdriver).toBeFalsy();
          expect(facts.initial).toBeFalsy();
        }
        if (userAgent) {
          expect(facts.ua).toBe(userAgent);
          expect(facts.header).toBe(userAgent);
        } else if (stealth !== false) {
          expect(facts.ua, label + " navigator UA").not.toContain(
            "HeadlessChrome",
          );
          // A popup starts its first request before the page-created CDP hook;
          // subsequent navigation uses the installed override, as in the recorder.
          if (label === "popup") {
            await page.reload();
            expect(
              await page.evaluate(() => (window as any).requestUserAgent),
            ).not.toContain("HeadlessChrome");
          } else
            expect(facts.header, label + " request UA").not.toContain(
              "HeadlessChrome",
            );
        }
        expect(facts.gpu).toMatch(/swiftshader|llvmpipe|software/i);
      }
    } finally {
      await context?.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 200,
      });
    }
  },
  60000,
);

it.runIf(process.env.AGENTCAST_TEST_EXPLORATION_GPU === "1")(
  "executes shared page callbacks through the production tsx runtime",
  async () => {
    const result = await promisify(execFile)(
      process.execPath,
      [
        "--import",
        "tsx",
        fileURLToPath(new URL("./test/tsx-actions.mts", import.meta.url)),
      ],
      { timeout: 30_000 },
    );
    expect(result.stdout).toContain("tsx action verified");
  },
  35_000,
);

it
  .runIf(process.env.AGENTCAST_TEST_EXPLORATION_GPU === "1")
  .each(["auto", "cpu"] as const)(
  "verifies persistent Chrome (%s), captures video and closes on cancellation",
  async (preference) => {
    const root = await mkdtemp(join(tmpdir(), "agentcast-exploration-gpu-"));
    const controller = new AbortController();
    let context:
      | Awaited<ReturnType<typeof launchExplorationChrome>>["context"]
      | undefined;
    try {
      const launched = await launchExplorationChrome(join(root, "profile"), {
        gpu: preference,
        signal: controller.signal,
        launchOptions: {
          ...(process.env.CHROME_PATH
            ? { executablePath: process.env.CHROME_PATH }
            : {}),
          args: [
            "--remote-debugging-port=0",
            "--remote-debugging-address=127.0.0.1",
          ],
        },
        contextOptions: {
          viewport: { width: 1280, height: 720 },
          recordVideo: {
            dir: join(root, "video"),
            size: { width: 1280, height: 720 },
          },
        },
      });
      context = launched.context;
      console.info("Exploration GPU:", JSON.stringify(launched.gpu));
      expect(launched.gpu.attempts.at(-1)?.status).toBe("selected");
      if (preference === "cpu") {
        expect(launched.gpu.backend).toBe("cpu");
        expect(launched.gpu.hardwareAccelerated).toBe(false);
      } else if (process.env.AGENTCAST_REQUIRE_GPU === "1") {
        expect(launched.gpu.hardwareAccelerated).toBe(true);
        expect(launched.gpu.featureStatus.gpu_compositing).toBe("enabled");
      }
      const page = context.pages()[0] ?? (await context.newPage());
      await page.setContent(
        "<h1>Exploration GPU fixture</h1><button onclick=\"this.textContent='Ready'\">Preview</button>",
      );
      await page.getByRole("button", { name: "Preview" }).click();
      await expect
        .poll(() => page.getByRole("button").textContent())
        .toBe("Ready");
      expect(await page.screenshot()).toBeInstanceOf(Buffer);
      const closed = new Promise<void>((resolve) =>
        context!.once("close", () => resolve()),
      );
      const browser = context.browser()!;
      const disconnected = new Promise<void>((resolve) =>
        browser.once("disconnected", () => resolve()),
      );
      controller.abort();
      await closed;
      await disconnected;
      expect(browser.isConnected()).toBe(false);
      const videos = await readdir(join(root, "video"));
      expect(videos.some((file) => file.endsWith(".webm"))).toBe(true);
      for (const file of videos)
        expect((await stat(join(root, "video", file))).size).toBeGreaterThan(0);
    } finally {
      await context?.close().catch(() => {});
      await rm(root, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 200,
      });
    }
  },
  90_000,
);
