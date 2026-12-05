/** Build inputs of the deployed image, as tee/deploy.sh prints them; null when not configured. */
export type Provenance = { sourceCommit: string | null; imageSha256: string | null };

function hex(name: string, value: string | undefined, length: number): string | null {
  const v = value?.trim().toLowerCase();
  if (!v) return null;
  if (!new RegExp(`^[0-9a-f]{${length}}$`).test(v)) throw new Error(`${name} must be ${length} hex characters`);
  return v;
}

export function provenanceFromEnv(env: { TEE_SOURCE_COMMIT?: string; TEE_IMAGE_SHA256?: string }): Provenance {
  return {
    sourceCommit: hex("TEE_SOURCE_COMMIT", env.TEE_SOURCE_COMMIT, 40),
    imageSha256: hex("TEE_IMAGE_SHA256", env.TEE_IMAGE_SHA256, 64),
  };
}
