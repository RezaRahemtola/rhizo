import { useQuery } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { httpsOnly, MIRROR_OVERRIDE, type Env, type Info, type NetworkInfo } from "./api";
import { useApi } from "./queries";

type NetworkState = {
  info: Info | undefined;
  infoError: Error | null;
  env: Env;
  setEnv: (e: Env) => void;
  network: NetworkInfo | undefined;
  mirrorBase: string;
  /** Base URL clients should call, as the API advertises it. */
  publicUrl: string;
};

const STORAGE_KEY = "rhizo-env";
const DEFAULT_MIRROR: Record<Env, string> = {
  testnet: "https://testnet.mirrornode.hedera.com",
  mainnet: "https://mainnet.mirrornode.hedera.com",
};

const NetworkContext = createContext<NetworkState | null>(null);

export function useInfo() {
  const a = useApi();
  return useQuery({ queryKey: [a.base, "info"], queryFn: a.info, staleTime: 60_000 });
}

/** `fixedEnv` pins the network and ignores the stored choice. */
export function NetworkProvider({ children, fixedEnv }: { children: ReactNode; fixedEnv?: Env }) {
  const apiBase = useApi().base;
  const { data: info, error } = useInfo();
  const [chosen, setChosen] = useState<Env | null>(() => {
    const v = localStorage.getItem(STORAGE_KEY);
    return v === "testnet" || v === "mainnet" ? v : null;
  });

  const available = info?.networks.map((n) => n.env) ?? [];
  // Without a stored choice (or one the API no longer serves), mainnet when served, else the API's first network.
  const fallback: Env = available.length === 0 || available.includes("mainnet") ? "mainnet" : available[0]!;
  const env: Env = fixedEnv ?? (chosen && (available.length === 0 || available.includes(chosen)) ? chosen : fallback);

  useEffect(() => {
    if (chosen) localStorage.setItem(STORAGE_KEY, chosen);
  }, [chosen]);

  const value = useMemo<NetworkState>(() => {
    const network = info?.networks.find((n) => n.env === env);
    const mirrorBase = MIRROR_OVERRIDE ?? httpsOnly(info?.mirrorNode[env])?.replace(/\/+$/, "") ?? DEFAULT_MIRROR[env];
    const publicUrl = info?.publicUrl ? info.publicUrl.replace(/\/+$/, "") : apiBase;
    return { info, infoError: error, env, setEnv: fixedEnv ? () => {} : setChosen, network, mirrorBase, publicUrl };
  }, [info, error, env, fixedEnv, apiBase]);

  return <NetworkContext value={value}>{children}</NetworkContext>;
}

export function useNetwork(): NetworkState {
  const ctx = useContext(NetworkContext);
  if (!ctx) throw new Error("useNetwork outside NetworkProvider");
  return ctx;
}
