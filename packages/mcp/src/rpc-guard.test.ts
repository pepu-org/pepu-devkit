import { describe, expect, it, vi } from "vitest";
import { guarded, isRateLimited, toToolError, withRpcRetry } from "./rpc-guard.js";
import { PepuToolError } from "./errors.js";

describe("rpc guard", () => {
  it("retries a rate-limited call with backoff and then succeeds", async () => {
    const fn = vi.fn().mockRejectedValueOnce(new Error("HTTP request failed. Status: 429 Too Many Requests")).mockRejectedValueOnce(new Error("rate limit exceeded")).mockResolvedValue("ok");
    await expect(withRpcRetry(fn, { baseDelayMs: 1 })).resolves.toBe("ok");
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it("is bounded: gives up after the last attempt and maps to a short error", async () => {
    const fn = vi.fn().mockRejectedValue(new Error("Status: 429"));
    await expect(guarded(fn, { attempts: 2, baseDelayMs: 1 })).rejects.toThrow(/rate limiting/);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("does not retry other errors", async () => {
    const fn = vi.fn().mockRejectedValue(new Error("nope"));
    await expect(guarded(fn, { baseDelayMs: 1 })).rejects.toBeInstanceOf(PepuToolError);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("maps known contract errors and truncates dumps", () => {
    expect(() => toToolError(new Error(`The contract function "sell" reverted with the following signature: UnknownToken() ${"y".repeat(9000)}`))).toThrow(/UnknownToken[\s\S]*no launch/);
    expect(() => toToolError(new Error("AmountExceedsSold(1,2)"))).toThrow(/larger than the tokens sold/);
    try {
      toToolError(new Error("z".repeat(9000)));
    } catch (e) {
      expect((e as Error).message.length).toBeLessThan(600);
    }
    expect(isRateLimited(new Error("fine"))).toBe(false);
  });

  it("passes tool errors through unchanged", () => {
    const e = new PepuToolError("already actionable");
    expect(() => toToolError(e)).toThrow(e);
  });
});
