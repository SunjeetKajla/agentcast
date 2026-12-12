/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  launchRecorderBrowser,
  replayKey,
  serializeLocator,
  resolveTarget,
  parseLocator,
  LocatorResolutionError,
  waitForSettle,
  verifyOutcome,
  snapshotOutcome,
  type SemanticLocator,
  type RecorderBrowser,
  type RecorderBrowserOptions,
} from "@agentcast/recorder";
import {
  Flow,
  ReplayPlan,
  type SurveyPage,
  type LocatorStrategy,
  type Target,
} from "@agentcast/shared";
import { accessProblem, diagnosticUrl, productEntry } from "./access";
import { DESTRUCTIVE, hasSecretTarget } from "./normalize";
import type { BrowserAdapter, BrowserOptions } from "./runtime";
import { signInLocally } from "./sign-in";
import { captureLogo } from "./logo";
import { MASK_COLOR, capturePages, hideConsent, waitForPaintedText } from "./captures";
import { liveScore, pathLabel, type ControlCounts } from "./survey";
import { captureCloud } from "./cloud";
import { evaluateInPage } from "./evaluate";

type Page = RecorderBrowser["page"];
type Locator = ReturnType<Page["getByText"]>;
export class PageAccessError extends Error {
  constructor(
    readonly kind: "blocked" | "sign-in-required" | "unavailable",
    message: string,
  ) {
    super(message);
    this.name = "PageAccessError";
  }
}
export const safeId = (id: string) => {
  if (!/^[a-z0-9_-][a-z0-9_.-]{0,100}$/i.test(id) || id.includes(".."))
    throw new Error("Unsafe artifact identifier.");
  return id;
};

async function pageIssue(page: Page) {
  const state = await evaluateInPage(page, () => {
    const visible = (element: Element) => {
      for (
        let current: Element | null = element;
        current;
        current = current.parentElement
      ) {
        const style = getComputedStyle(current);
        if (
          style.display === "none" ||
          style.visibility === "hidden" ||
          Number(style.opacity) === 0
        )
          return false;
      }
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const parts: string[] = [];
    const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    let size = 0;
    while ((node = walk.nextNode()) && size < 4000) {
      const parent = node.parentElement;
      if (
        !parent ||
        /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(parent.tagName) ||
        !visible(parent)
      )
        continue;
      const text = node.textContent?.trim();
      if (text) {
        parts.push(text);
        size += text.length;
      }
    }
    return {
      title: document.title,
      text: parts.join("\n"),
      usableControls: [...document.querySelectorAll("button,input,canvas")].filter(visible).length,
      password: [...document.querySelectorAll("input[type=password]")].some(
        visible,
      ),
      provider: [...document.querySelectorAll("button,a")]
        .filter(visible)
        .some((element) =>
          /^(continue|sign in|sign up|log in) with (google|github|microsoft|apple|email|sso)/i.test(
            element.textContent?.trim() ?? "",
          ),
        ),
    };
  });
  const challenge = accessProblem(
    `${state.title}\n${state.text.length < 2000 ? state.text : ""}`,
  );
  if (challenge?.kind === "blocked")
    throw new PageAccessError("blocked", challenge.message);
  const authPage = /\/(sign-?in|sign-?up|log-?in|register|auth)(\/|$)/i.test(
    new URL(page.url()).pathname,
  );
  if (
    (state.password && (authPage || state.text.length < 1000)) ||
    (state.provider && authPage)
  )
    throw new PageAccessError(
      "sign-in-required",
      "The product entrance requires sign-in. Use sign-in-once for authenticated features.",
    );
  if (
    state.text.trim().length < 20 &&
    !state.usableControls
  )
    throw new PageAccessError(
      "unavailable",
      "The product page did not render usable content.",
    );
}

async function readyPage(page: Page, signal?: AbortSignal) {
  // DOMContentLoaded can precede a client-rendered app by a long way: Linear's public demo shows
  // "Loading…" for ~15 s and its workspace at ~25 s. A page that renders returns at once.
  const until = Date.now() + 30_000;
  for (;;) {
    signal?.throwIfAborted();
    try {
      await pageIssue(page);
      return;
    } catch (error) {
      if (
        Date.now() >= until ||
        (!/AGENTCAST_PAGE_NOT_READY/.test((error as Error).message) &&
          (!(error instanceof PageAccessError) || error.kind !== "unavailable"))
      )
        throw error;
      await delay(150, undefined, { signal });
    }
  }
}

/** A navigation lifecycle timeout alone is not proof that the product failed to open. */
export async function openProduct(
  page: Page,
  url: string,
  authorized: string,
  signal?: AbortSignal,
) {
  const destination = productEntry(url, authorized);
  signal?.throwIfAborted();
  let last: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await page.goto(destination, {
        waitUntil: "domcontentloaded",
        timeout: 20_000,
      });
      if (response && response.status() >= 400)
        throw new PageAccessError(
          response.status() === 401
            ? "sign-in-required"
            : response.status() === 403 || response.status() === 429
              ? "blocked"
              : "unavailable",
          `The product entrance returned HTTP ${response.status()}.`,
        );
      productEntry(page.url(), authorized);
      await readyPage(page, signal);
      return;
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof PageAccessError) throw error;
      last = error;
      if (/timeout/i.test((error as Error).message)) {
        try {
          productEntry(page.url(), authorized);
          await readyPage(page, signal);
          return;
        } catch (issue) {
          if (issue instanceof PageAccessError && issue.kind !== "unavailable")
            throw issue;
        }
      }
      // Any other navigation error (an aborted load, a dropped connection) gets one more try.
      await delay(1000, undefined, { signal });
    }
  }
  const reason = (last as Error | undefined)?.message
    ?.split("\n")[0]
    ?.slice(0, 160);
  throw new PageAccessError(
    "unavailable",
    `The product entrance could not be opened (${reason || "navigation failure"}); no usable page was confirmed.`,
  );
}

// Serialized into the page by evaluateInPage: these use nothing from this module.

/** Short labels along the header, where a hover can open a menu. Accounts and contact are left alone. */
function menuTriggers() {
  const shown = (element: Element) => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 2 && rect.height > 2 && style.display !== "none" && style.visibility !== "hidden";
  };
  const bars = [...document.querySelectorAll("header,nav,[role=navigation]")].filter(shown);
  const skip = /log ?(in|out)|sign ?(in|up|out)|register|contact|cart|account|buy|subscribe/i;
  const out: { x: number; y: number; opens: boolean }[] = [];
  const seen = new Set<string>();
  for (const bar of bars)
    for (const element of bar.querySelectorAll("a,button,[role=button],[role=menuitem],[aria-haspopup],[aria-expanded],li,span")) {
      const rect = element.getBoundingClientRect();
      const text = (element.textContent ?? "").trim().replace(/\s+/g, " ");
      if (!shown(element) || rect.top > innerHeight * 0.25 || rect.height > 80) continue;
      if (text.length < 2 || text.length > 24 || skip.test(text) || seen.has(text)) continue;
      seen.add(text);
      const opens =
        element.matches("button,[role=button]") &&
        (element.hasAttribute("aria-haspopup") || element.getAttribute("aria-expanded") === "false");
      out.push({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, opens });
    }
  return out.slice(0, 10);
}

/** Visible links not reported before; the first call in a page records the baseline. */
function newlyShownLinks() {
  const host = window as unknown as { __agentcastSeen?: WeakSet<Element> };
  const baseline = !host.__agentcastSeen;
  const seen = (host.__agentcastSeen ??= new WeakSet<Element>());
  const out: { text: string; href: string }[] = [];
  for (const link of document.querySelectorAll<HTMLAnchorElement>("a[href]")) {
    const rect = link.getBoundingClientRect();
    const style = getComputedStyle(link);
    if (rect.width <= 2 || rect.height <= 2 || style.display === "none" || style.visibility === "hidden") continue;
    if (seen.has(link)) continue;
    seen.add(link);
    if (!baseline && /^https?:/.test(link.href))
      out.push({ text: (link.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 100), href: link.href });
  }
  return out;
}

/** What a page offers to operate, outside its header and footer, and what it says it is. */
function readControls() {
  const shown = (element: Element) => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 2 && rect.height > 2 && style.display !== "none" && style.visibility !== "hidden";
  };
  const main = (selector: string) =>
    [...document.querySelectorAll(selector)].filter(
      (element) => shown(element) && !element.closest("header,nav,footer,[role=navigation],[role=contentinfo]"),
    );
  const named = (pattern: RegExp) =>
    main("button,[role=button],a").filter((element) =>
      pattern.test((element.getAttribute("aria-label") || element.textContent || "").trim().slice(0, 80)),
    ).length;
  const contactField = /e-?mail|phone|first.?name|last.?name|company|password/i;
  const input = main("textarea,[contenteditable=true],input:not([type]),input[type=text],input[type=search],input[type=url]").filter(
    (element) => !contactField.test([element.getAttribute("name"), element.getAttribute("placeholder"), element.getAttribute("aria-label")].join(" ")),
  ).length;
  const counts = {
    input,
    file: document.querySelectorAll("input[type=file]").length,
    play: named(/\b(play|listen|pause)\b/i) + main("audio").length,
    choice: main("select,[role=combobox],[role=radio],input[type=radio],[role=slider],input[type=range],[role=switch]").length,
    tab: main("[role=tab]").length,
    action: named(/^(generate|run|translate|transcribe|convert|analy[sz]e|summari[sz]e|create|ask)\b/i),
    demo: named(/playground|live demo|interactive demo|try it|try now/i),
  };
  const heading = document.querySelector("h1")?.textContent?.trim().replace(/\s+/g, " ") ?? "";
  const body = (document.querySelector("main") ?? document.body) as HTMLElement;
  const description = document.querySelector<HTMLMetaElement>("meta[name=description]")?.content?.trim() ?? "";
  return { counts, summary: [heading, description].filter(Boolean).join(" — "), text: body.innerText.replace(/\s+/g, " ").trim().slice(0, 1200) };
}

export function localBrowserAdapter(
  launch: RecorderBrowserOptions = {},
): BrowserAdapter {
  const withPage = async <T>(
    url: string,
    options: BrowserOptions,
    run: (page: Page) => Promise<T>,
  ) => {
    options.signal?.throwIfAborted();
    const deadline = new AbortController();
    const timeoutMs = options.timeoutMs ?? 60000;
    const timer = setTimeout(
      () =>
        deadline.abort(
          new PageAccessError(
            "unavailable",
            `Local page inspection or rehearsal exceeded its ${Math.round(timeoutMs / 1000)} s deadline.`,
          ),
        ),
      timeoutMs,
    );
    const signal = options.signal
      ? AbortSignal.any([options.signal, deadline.signal])
      : deadline.signal;
    let session: Awaited<ReturnType<typeof launchRecorderBrowser>> | undefined;
    let rejectAbort!: (reason: unknown) => void;
    const aborted = new Promise<never>((_, reject) => {
      rejectAbort = reject;
    });
    const abort = () => {
      rejectAbort(signal.reason);
      void session?.close().catch(() => {});
    };
    signal.addEventListener("abort", abort, { once: true });
    const work = (async () => {
      session = await launchRecorderBrowser({
        ...launch,
        signal,
        deviceScaleFactor: 1,
        storageState: options.storageState,
      });
      signal.throwIfAborted();
      session.page.setDefaultTimeout(6000);
      await openProduct(session.page, url, options.authorizedUrl, signal);
      return run(session.page);
    })();
    try {
      return await Promise.race([work, aborted]);
    } catch (error) {
      if (
        options.storageState &&
        error instanceof PageAccessError &&
        error.kind === "sign-in-required"
      )
        throw new PageAccessError(
          "sign-in-required",
          "The saved session was rejected or has expired at this app entrance. Sign in again before exploring authenticated flows.",
        );
      throw error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      // A renderer can hang context.close as well as evaluate. Browser.close owns process cleanup.
      if (session)
        await session.close().catch((error) => {
          if (!signal.aborted) throw error;
        });
    }
  };
  return {
    signIn: signInLocally,
    readPage: (url, options) =>
      withPage(url, options, async (page) => {
        const read = await evaluateInPage(page, () => ({
          title: document.title,
          description:
            document.querySelector<HTMLMetaElement>("meta[name=description]")
              ?.content ?? null,
          language: document.documentElement.lang || null,
          text: (() => {
            const walker = document.createTreeWalker(
              document.body,
              NodeFilter.SHOW_TEXT,
            );
            const parts: string[] = [];
            let size = 0;
            let node: Node | null;
            while ((node = walker.nextNode()) && size < 40_000) {
              const parent = node.parentElement;
              if (
                !parent ||
                /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(parent.tagName) ||
                !parent.checkVisibility({
                  checkOpacity: true,
                  checkVisibilityCSS: true,
                })
              )
                continue;
              const text = node.textContent?.trim();
              if (text) {
                parts.push(text);
                size += text.length;
              }
            }
            return parts.join("\n").slice(0, 40_000);
          })(),
          links: [...document.querySelectorAll<HTMLAnchorElement>("a[href]")]
            .slice(0, 300)
            .map((link) => link.href),
        }));
        // Inputs aren't included by innerText; common credential tokens in ordinary text are masked too.
        read.text = read.text.replace(
          /\b(sk[-_](?:live[-_]|test[-_]|proj[-_])?[A-Za-z0-9_-]{12,}|Bearer\s+[A-Za-z0-9_.-]{15,})\b/g,
          "[redacted]",
        );
        return {
          ...read,
          url: diagnosticUrl(url),
          final_url: diagnosticUrl(page.url()),
          latency_ms: null,
        };
      }),
    inspect: (url, options) =>
      withPage(url, options, async (page) => {
        const data = await evaluateInPage(page, () => {
          const shown = (element: Element) => {
            const rect = element.getBoundingClientRect();
            for (
              let current: Element | null = element;
              current;
              current = current.parentElement
            ) {
              const style = getComputedStyle(current);
              if (
                style.display === "none" ||
                style.visibility === "hidden" ||
                Number(style.opacity) === 0
              )
                return false;
            }
            return rect.width > 2 && rect.height > 2;
          };
          const name = (element: Element) =>
            (element.getAttribute("aria-label") || element.textContent || "")
              .trim()
              .replace(/\s+/g, " ")
              .slice(0, 100);
          const button = [
            ...document.querySelectorAll("button, [role=button]"),
          ].filter(shown);
          const links = [
            ...document.querySelectorAll<HTMLAnchorElement>("a[href]"),
          ].filter(shown);
          const heading = document.querySelector("h1");
          const background =
            [document.body, document.documentElement]
              .map((element) => getComputedStyle(element).backgroundColor)
              .find(
                (color) =>
                  color !== "rgba(0, 0, 0, 0)" && color !== "transparent",
              ) || "#ffffff";
          const gradient = [
            ...document.querySelectorAll("main,header,section,body,body>div"),
          ]
            .filter(shown)
            .map((element) => ({
              style: getComputedStyle(element).backgroundImage,
              area:
                element.getBoundingClientRect().width *
                element.getBoundingClientRect().height,
            }))
            .filter((value) => /gradient\(/.test(value.style))
            .sort((a, b) => b.area - a.area)[0]
            ?.style.match(/rgba?\([^)]+\)|#[0-9a-f]{3,8}\b/gi)
            ?.slice(0, 4);
          return {
            facts: {
              url: location.href,
              title: document.title,
              heading: heading?.textContent?.trim(),
              height: document.documentElement.scrollHeight,
              viewport: innerHeight,
              links: links.slice(0, 150).map((link) => ({
                text: name(link),
                href: link.href,
                inNav: Boolean(link.closest("header,nav,[role=navigation]")),
              })),
              tabs: [...document.querySelectorAll("[role=tab]")]
                .filter(shown)
                .map(name),
              buttons: button.slice(0, 60).map(name),
            },
            colors: {
              background,
              text: getComputedStyle(heading ?? document.body).color,
            },
            gradient,
            samples: [
              {
                color:
                  document.querySelector<HTMLMetaElement>(
                    'meta[name="theme-color"]',
                  )?.content || "",
                weight: 100,
                from: "theme-color" as const,
              },
              ...button.slice(0, 40).map((element) => ({
                color: getComputedStyle(element).backgroundColor,
                weight: 20,
                from: "buttons" as const,
              })),
              ...links.slice(0, 40).map((element) => ({
                color: getComputedStyle(element).color,
                weight: 1,
                from: "links" as const,
              })),
            ],
            fonts: {
              display: getComputedStyle(heading ?? document.body).fontFamily,
              text: getComputedStyle(document.body).fontFamily,
            },
            radius:
              parseFloat(
                button[0] ? getComputedStyle(button[0]).borderRadius : "8",
              ) || 0,
          };
        });
        data.facts.url = productEntry(data.facts.url, options.authorizedUrl);
        let hero: string | undefined;
        let logo: Awaited<ReturnType<typeof captureLogo>>;
        let captures: { file: string; url: string }[] = [];
        let cloud: Awaited<ReturnType<typeof captureCloud>> = [];
        if (!options.storageState && options.captureAssets !== false) {
          await mkdir(join(options.dir, "brief"), { recursive: true });
          hero = "brief/hero.jpg";
          try {
            await page.screenshot({
              path: join(options.dir, hero),
              type: "jpeg",
              quality: 75,
              mask: [page.locator("input,textarea,[contenteditable=true]")],
              maskColor: MASK_COLOR,
            });
          } catch {
            options.signal?.throwIfAborted();
            hero = undefined;
          }
          logo = await captureLogo(page, options.dir);
          cloud = await captureCloud(page, options.dir).catch(() => []);
          captures = await capturePages(page, options.dir, {
            ...(options.signal ? { signal: options.signal } : {}),
          }).catch(() => []);
        }
        return { ...data, hero, logo, captures, cloud };
      }),
    menuLinks: (url, options) =>
      withPage(url, options, async (page) => {
        const triggers = await evaluateInPage(page, menuTriggers);
        await evaluateInPage(page, newlyShownLinks); // the baseline: what is visible without a menu
        const found = new Map<string, { text: string; href: string; inNav: boolean }>();
        const collect = async () => {
          const links = await evaluateInPage(page, newlyShownLinks);
          for (const link of links)
            if (!found.has(link.href)) found.set(link.href, { ...link, inNav: true });
          return links.length;
        };
        const away = page.viewportSize()?.height ?? 900;
        for (const trigger of triggers) {
          options.signal?.throwIfAborted();
          await page.mouse.move(trigger.x, trigger.y);
          await delay(450, undefined, { signal: options.signal });
          // A menu that opens on click only: its control says so, and nothing else is pressed.
          if (!(await collect()) && trigger.opens) {
            await page.mouse.click(trigger.x, trigger.y);
            await delay(350, undefined, { signal: options.signal });
            await collect();
            await page.keyboard.press("Escape");
          }
          await page.mouse.move(1, away - 2);
          await delay(150, undefined, { signal: options.signal });
        }
        return [...found.values()].slice(0, 80);
      }),
    surveyPages: (urls, options) => {
      const softMs = Math.min(110_000, 10_000 + urls.length * 6_000);
      return withPage(
        options.authorizedUrl,
        { ...options, timeoutMs: softMs + 50_000 },
        async (page) => {
          await mkdir(join(options.dir, "explore/survey"), { recursive: true });
          const pages: SurveyPage[] = [];
          const stopAt = Date.now() + softMs;
          for (const [index, url] of urls.entries()) {
            options.signal?.throwIfAborted();
            if (Date.now() > stopAt) break;
            try {
              await openProduct(page, url, options.authorizedUrl, options.signal);
              const painted = await waitForPaintedText(page, options.signal);
              const read = await evaluateInPage(page, readControls);
              const { live, signals } = liveScore(read.counts);
              let capture: string | undefined;
              if (painted && !options.storageState) {
                await hideConsent(page).catch(() => undefined);
                // The name is unique: the edit keeps assets by file name, beside brief/captures/NN.jpg.
                const file = `explore/survey/survey-${String(index + 1).padStart(2, "0")}.jpg`;
                await page.screenshot({
                  path: join(options.dir, file),
                  type: "jpeg",
                  quality: 80,
                  mask: [page.locator("input,textarea,[contenteditable=true]")],
                  maskColor: MASK_COLOR,
                });
                capture = file;
              }
              pages.push({
                url,
                label: pathLabel(url),
                summary: read.summary
                  .replace(
                    /\b(sk[-_](?:live[-_]|test[-_]|proj[-_])?[A-Za-z0-9_-]{12,}|Bearer\s+[A-Za-z0-9_.-]{15,})\b/g,
                    "[redacted]",
                  )
                  .slice(0, 320),
                text: read.text,
                status: "ok",
                live,
                signals,
                ...(capture ? { capture } : {}),
              });
            } catch (error) {
              options.signal?.throwIfAborted();
              pages.push({
                url,
                label: pathLabel(url),
                summary: "",
                text: "",
                status:
                  error instanceof PageAccessError && error.kind !== "unavailable"
                    ? "gated"
                    : "failed",
                live: 0,
                signals: [],
              });
            }
          }
          return pages;
        },
      );
    },
    rehearse: async (source, options) => {
      const flow = Flow.parse(source);
      safeId(flow.id);
      flow.steps.forEach((step) => safeId(step.id));
      if (flow.steps.some(hasSecretTarget))
        return {
          flow: {
            ...flow,
            selected: false,
            rehearsal: {
              ok: false,
              reason:
                "Secret inputs cannot be replayed from an agent report. Omit credential-entry steps and use a saved signed-in session.",
            },
          },
        };
      if (
        flow.steps.some((step) =>
          DESTRUCTIVE.test(
            [step.target?.text, step.target?.label, step.narrationHint]
              .filter(Boolean)
              .join(" "),
          ),
        )
      )
        return {
          flow: {
            ...flow,
            selected: false,
            rehearsal: {
              ok: false,
              reason:
                "Outward-facing and destructive actions are excluded from automatic rehearsal.",
            },
          },
        };
      const replay = ReplayPlan.parse({
        schemaVersion: 1,
        byFormFactor: { desktop: {} },
      });
      const steps: Flow["steps"] = [];
      let currentStep = flow.steps[0]?.id ?? "start";
      try {
        return await withPage(flow.startUrl, options, async (page) => {
          const started = Date.now();
          const dropped: string[] = [];
          let healed = false;
          for (const step of flow.steps) {
            currentStep = step.id;
            options.signal?.throwIfAborted();
            const before = await page.locator("body").innerText();
            const beforeUrl = page.url();
            const beforeState = await snapshotOutcome(page);
            const optional = isOptionalDismissal(step);
            let target: Awaited<ReturnType<typeof resolveSemantic>> | undefined;
            // The first step waits for the app to finish building (Linear's demo takes ~25 s);
            // later ones allow for a client-side navigation.
            if (step.target)
              target = await resolveSemantic(
                page,
                step.target,
                options.signal,
                optional ? 1500 : step === flow.steps[0] ? 30_000 : 8000,
                step,
              );
            if (optional && !target) continue;
            if (!target && step.target && options.healing && !healed) {
              healed = true;
              const resolved = await import("@agentcast/recorder").then((recorder) => recorder.resolveTarget(page, step, {
                signal: options.signal ?? new AbortController().signal,
                timeoutMs: 2000, heal: true, llm: options.healing!.llm,
                onLlmEvent: options.healing!.onEvent, secretValues: [],
              })).catch(() => undefined);
              options.signal?.throwIfAborted();
              if (resolved?.entry) {
                const recorder = await import("@agentcast/recorder");
                const spec = recorder.parseLocator(resolved.entry.locator);
                if (spec) target = { locator: resolved.locator, spec, strategy: resolved.entry.strategy };
              }
            }
            if (
              ["click", "type", "select", "hover"].includes(step.action) &&
              !target
            )
              throw new Error(
                `Step ${step.id}: no unique visible element matched.`,
              );
            if (target)
              // The recorder's key and locator format, so it tries first what replayed here.
              replay.byFormFactor.desktop![replayKey(step.id, flow.id)] = {
                strategy: target.strategy,
                locator: serializeLocator(target.spec),
                lastOk: new Date().toISOString(),
              };
            if (target && step.action !== "scroll")
              await reveal(page, target.locator, options.signal);
            // A click with no stated outcome must change the page, as the recorder will demand.
            const shape =
              step.action === "click" && !step.expect?.length
                ? await snapshotOutcome(page, [])
                : undefined;
            switch (step.action) {
              case "navigate":
                await openProduct(
                  page,
                  step.value || flow.startUrl,
                  options.authorizedUrl,
                  options.signal,
                );
                break;
              case "click":
                await clickWithRecovery(
                  page,
                  target!.locator,
                  step,
                  options.signal,
                );
                break;
              case "type":
                await target!.locator.fill(step.value ?? "");
                break;
              case "select":
                await target!.locator.selectOption(step.value ?? "");
                break;
              case "hover":
                await target!.locator.hover();
                break;
              case "press":
                if (target) await target.locator.press(step.value || "Enter");
                else await page.keyboard.press(step.value || "Enter");
                break;
              case "scroll": {
                const distance = Number(step.value ?? "600");
                if (!Number.isFinite(distance) || Math.abs(distance) > 10000)
                  throw new Error("Invalid scroll distance.");
                // The recorder scrolls the window only. A page whose window can't move that way
                // (an app that scrolls an inner panel, or already at the end) would fail every
                // take, so the scroll is left out of the flow.
                if (!step.target) {
                  const room = await page.evaluate(
                    (d) =>
                      d > 0
                        ? document.documentElement.scrollHeight -
                          innerHeight -
                          scrollY
                        : scrollY,
                    distance,
                  );
                  if (room < 40) {
                    dropped.push(step.id);
                    continue;
                  }
                }
                await page.mouse.wheel(0, distance);
                break;
              }
              case "wait":
                const wait = /^(\d+(?:\.\d+)?)(ms|s)?$/.exec(
                  step.value ?? "300ms",
                );
                await delay(
                  Math.min(
                    10000,
                    wait ? Number(wait[1]) * (wait[2] === "s" ? 1000 : 1) : 0,
                  ),
                  undefined,
                  { signal: options.signal },
                );
                break;
            }
            productEntry(page.url(), options.authorizedUrl);
            await waitForSettle(page, {
              signal: options.signal,
              timeoutMs: 4000,
            });
            await pageIssue(page);
            // A click that changes nothing (a toast that ignores clicks and closes on its own) adds
            // nothing to a video and would fail every recording take: leave it out of the flow.
            if (shape && !(await pageChanged(page, shape, options.signal))) {
              dropped.push(step.id);
              continue;
            }
            const verified = await verifyOutcome(page, step, beforeState, {
              signal: options.signal,
              locator: target?.locator,
              timeoutMs: step.expect?.length ? 15_000 : 5000,
            });
            const next = { ...step, expect: verified.learned };
            if (!options.storageState) {
              const frame = `explore/frames/${flow.id}/${step.id}.jpg`;
              await mkdir(join(options.dir, "explore/frames", flow.id), {
                recursive: true,
              });
              await page.screenshot({
                path: join(options.dir, frame),
                type: "jpeg",
                quality: 70,
                mask: [page.locator("input,textarea,[contenteditable=true]")],
                maskColor: MASK_COLOR,
              });
              next.frame = frame;
            }
            steps.push(next);
          }
          if (!steps.some((s) => !["wait", "navigate"].includes(s.action)))
            throw new Error(
              `Step ${dropped[0] ?? flow.steps[0]?.id}: the page did not change.`,
            );
          return {
            flow: Flow.parse({
              ...flow,
              steps,
              rehearsal: { ok: true, seconds: (Date.now() - started) / 1000 },
            }),
            replay,
          };
        });
      } catch (error) {
        options.signal?.throwIfAborted();
        return {
          flow: {
            ...flow,
            steps: flow.steps.map((s) => steps.find((done) => done.id === s.id) ?? s),
            selected: false,
            rehearsal: {
              ok: false,
              // Our own step messages say which step failed and how; anything else (a browser
              // error that may quote page content) stays generic.
              reason:
                error instanceof PageAccessError ||
                /^Step [\w-]+: /.test((error as Error).message)
                  ? (error as Error).message
                  : `Step ${currentStep}: ${/Outcome/.test((error as Error).name) ? "the expected result was not verified" : "the target or action could not be replayed uniquely"}. Completed step frames are retained.`,
            },
          },
          replay,
        };
      }
    },
  };
}

/** Whether the page (its URL or the recorder's outcome signature) changes within 2.5 s. */
async function pageChanged(
  page: Page,
  before: Awaited<ReturnType<typeof snapshotOutcome>>,
  signal?: AbortSignal,
): Promise<boolean> {
  const until = Date.now() + 2500;
  for (;;) {
    const after = await snapshotOutcome(page, []);
    if (after.url !== before.url || after.signature !== before.signature)
      return true;
    if (Date.now() >= until) return false;
    await delay(200, undefined, { signal });
  }
}

/**
 * The one visible element a target names, by role, label, placeholder or exact text, retried until
 * `waitMs` passes: a client-rendered app can still be building its UI when the page counts as loaded.
 */
async function resolveSemantic(
  page: Page,
  target: Target,
  signal?: AbortSignal,
  waitMs = 2000,
  /** The step, so ties break the way the recorder breaks them (its near hint, the viewport, links). */
  step?: Flow["steps"][number],
): Promise<
  | { locator: Locator; spec: SemanticLocator; strategy: LocatorStrategy }
  | undefined
> {
  try {
    const resolved = await resolveTarget(
      page,
      step ?? { id: "check", action: "click", target },
      {
        signal,
        timeoutMs: waitMs,
        persist: false,
      },
    );
    const spec = resolved.entry && parseLocator(resolved.entry.locator);
    return spec
      ? { locator: resolved.locator, spec, strategy: resolved.strategy }
      : undefined;
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof LocatorResolutionError) return undefined;
    throw error;
  }
}

/**
 * Bring an off-screen target into view and let it settle before acting. Sections that hydrate when
 * they scroll into view drop a click that arrives with the scroll (Sarvam's demo tabs), and the
 * scroll alone would otherwise count as the click's change.
 */
async function reveal(page: Page, locator: Locator, signal?: AbortSignal) {
  const box = await locator.boundingBox({ timeout: 1000 }).catch(() => null);
  const size = page.viewportSize();
  if (!box || !size || (box.y >= 0 && box.y + box.height <= size.height)) return;
  await locator.scrollIntoViewIfNeeded({ timeout: 1500 }).catch(() => {});
  await delay(600, undefined, { signal });
}

/** Popup dismissal can be absent in another fresh visit; it is not the product's payoff. */
export function isOptionalDismissal(step: Flow["steps"][number]): boolean {
  return (
    step.action === "click" &&
    /^(close|dismiss|skip|not now|no[, ]+thanks|got it|maybe later|[×✕✖])(?:\b|$)/i.test(
      step.target?.text || step.target?.label || "",
    )
  );
}

/** Ported from the reference compiler: let the UI dismiss an overlay, then try a real click again. */
async function clickWithRecovery(
  page: Page,
  locator: Locator,
  step: Flow["steps"][number],
  signal?: AbortSignal,
) {
  try {
    if (await locator.evaluate((el) => el instanceof HTMLInputElement && el.type === "radio")) await locator.check({ timeout: 4000 });
    else await locator.click({ timeout: 4000 });
  } catch (error) {
    signal?.throwIfAborted();
    // A timeout after a dispatched click could duplicate a state change; only retry hit-test failures.
    if (
      !/intercepts pointer events|not stable|not visible|outside of the viewport/i.test(
        (error as Error).message,
      )
    )
      throw error;
    await page.keyboard.press("Escape");
    const viewport = page.viewportSize();
    await page.mouse.move(
      viewport ? viewport.width - 2 : 0,
      viewport ? viewport.height - 2 : 0,
    );
    await delay(300, undefined, { signal });
    await locator.click({ timeout: 4000 }).catch(() => {
      throw new Error(
        `Step ${step.id}: the element "${step.target?.text || step.target?.label || "target"}" is still covered or unstable after dismissing the overlay.`,
      );
    });
  }
}
