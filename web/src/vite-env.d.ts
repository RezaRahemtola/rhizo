/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_URL?: string;
  readonly VITE_MIRROR_NODE_URL?: string;
  readonly VITE_BETA_API_URL?: string;
  readonly VITE_BETA_PROXY_TARGET?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
