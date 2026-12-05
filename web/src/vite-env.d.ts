/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_URL?: string;
  readonly VITE_MIRROR_NODE_URL?: string;
  readonly VITE_BETA_API_URL?: string;
  readonly VITE_BETA_PROXY_TARGET?: string;
  readonly VITE_ALEPH_PROXY_TARGET?: string;
  /** Address that must have published the beta's V-PROGRAM message; unset leaves the publisher unpinned. */
  readonly VITE_BETA_DEPLOYER?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
