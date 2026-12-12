import { describe, expect, it } from "vitest";
import { failureReason } from "./actions";

describe("why an action failed", () => {
  it("names the cause in fixed words, never the browser's text", () => {
    const secret = "Timeout 5000ms exceeded waiting for <div>private page text</div>";
    expect(failureReason(new Error(secret))).toBe("the browser timed out waiting for it");
    expect(failureReason(Object.assign(new Error("locator.not-found: no verified target"), { name: "LocatorResolutionError" }))).toMatch(/not visible on screen/);
    expect(failureReason(new Error("Observed target is ambiguous under replay semantics"))).toBe("more than one element matches this target");
    expect(failureReason(new Error("<button> intercepts pointer events"))).toBe("another element is covering it");
    expect(failureReason(new Error("Destructive or outward-facing action"))).toBe("the safety rules do not allow this control");
    expect(failureReason(new Error("something else entirely"))).toBeUndefined();
  });
});
