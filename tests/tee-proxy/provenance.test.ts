import { describe, expect, it } from "vitest";
import { provenanceFromEnv } from "../../src/tee-proxy/provenance.js";

const COMMIT = "a".repeat(40);
const IMAGE = "b".repeat(64);

describe("proxy provenance", () => {
  it("is null when unset or blank", () => {
    expect(provenanceFromEnv({})).toEqual({ sourceCommit: null, imageSha256: null });
    expect(provenanceFromEnv({ TEE_SOURCE_COMMIT: " ", TEE_IMAGE_SHA256: "" })).toEqual({ sourceCommit: null, imageSha256: null });
  });

  it("accepts hex of the right length, trimmed and lowercased", () => {
    expect(provenanceFromEnv({ TEE_SOURCE_COMMIT: ` ${COMMIT.toUpperCase()} `, TEE_IMAGE_SHA256: IMAGE })).toEqual({
      sourceCommit: COMMIT,
      imageSha256: IMAGE,
    });
  });

  it.each([
    [{ TEE_SOURCE_COMMIT: "a".repeat(39) }, /TEE_SOURCE_COMMIT/],
    [{ TEE_SOURCE_COMMIT: "g".repeat(40) }, /TEE_SOURCE_COMMIT/],
    [{ TEE_IMAGE_SHA256: "b".repeat(63) }, /TEE_IMAGE_SHA256/],
    [{ TEE_IMAGE_SHA256: `sha256:${"b".repeat(64)}` }, /TEE_IMAGE_SHA256/],
  ])("rejects %j", (env, err) => {
    expect(() => provenanceFromEnv(env)).toThrow(err);
  });

  it("is required in production", () => {
    expect(() => provenanceFromEnv({ NODE_ENV: "production" })).toThrow(/TEE_SOURCE_COMMIT.*required/);
    expect(() => provenanceFromEnv({ NODE_ENV: "production", TEE_SOURCE_COMMIT: COMMIT })).toThrow(/TEE_IMAGE_SHA256.*required/);
    expect(provenanceFromEnv({ NODE_ENV: "production", TEE_SOURCE_COMMIT: COMMIT, TEE_IMAGE_SHA256: IMAGE })).toEqual({
      sourceCommit: COMMIT,
      imageSha256: IMAGE,
    });
  });
});
