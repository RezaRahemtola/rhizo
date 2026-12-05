import { describe, expect, it, vi } from "vitest";
import { waitForAccount } from "../../src/tee/funding.js";

describe("waitForAccount", () => {
  it("polls the mirror every 15 s until the alias resolves", async () => {
    const replies = [
      new Response("{}", { status: 404 }),
      new Response("{}", { status: 404 }),
      Response.json({ account: "0.0.42" }),
    ];
    const mirror = vi.fn(async (_path: string) => replies.shift()!);
    const sleep = vi.fn(async (_ms: number) => {});
    await expect(waitForAccount("0xabc", { mirror, sleep })).resolves.toBe("0.0.42");
    expect(mirror).toHaveBeenCalledWith("/api/v1/accounts/0xabc");
    expect(mirror).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls).toEqual([[15_000], [15_000]]);
  });

  it("keeps polling through mirror errors", async () => {
    let n = 0;
    const mirror = vi.fn(async () => {
      if (n++ === 0) throw new Error("network down");
      return Response.json({ account: "0.0.7" });
    });
    const sleep = vi.fn(async () => {});
    await expect(waitForAccount("0xabc", { mirror, sleep })).resolves.toBe("0.0.7");
    expect(sleep).toHaveBeenCalledTimes(1);
  });
});
