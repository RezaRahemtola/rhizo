import { useQuery } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { API_URL, api, httpsOnly, MIRROR_OVERRIDE, type Env, type Info, type NetworkInfo } from "./api";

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
  return useQuery({ queryKey: ["info"], queryFn: api.info, staleTime: 60_000 });
}

export function NetworkProvider({ children }: { children: ReactNode }) {
  const { data: info, error } = useInfo();
  const [chosen, setChosen] = useState<Env | null>(() => {
    const v = localStorage.getItem(STORAGE_KEY);
    return v === "testnet" || v === "mainnet" ? v : null;
  });

  const available = info?.networks.map((n) => n.env) ?? [];
  // Without a stored choice (or one the API no longer serves), mainnet when served, else the API's first network.
  const fallback: Env = available.length === 0 || available.includes("mainnet") ? "mainnet" : available[0]!;
  const env: Env = chosen && (available.length === 0 || available.includes(chosen)) ? chosen : fallback;

  useEffect(() => {
    if (chosen) localStorage.setItem(STORAGE_KEY, chosen);
  }, [chosen]);

  const value = useMemo<NetworkState>(() => {
    const network = info?.networks.find((n) => n.env === env);
    const mirrorBase = MIRROR_OVERRIDE ?? httpsOnly(info?.mirrorNode[env])?.replace(/\/+$/, "") ?? DEFAULT_MIRROR[env];
    const publicUrl = info?.publicUrl ? info.publicUrl.replace(/\/+$/, "") : API_URL;
    return { info, infoError: error, env, setEnv: setChosen, network, mirrorBase, publicUrl };
  }, [info, error, env]);

  return <NetworkContext value={value}>{children}</NetworkContext>;
}

export function useNetwork(): NetworkState {
  const ctx = useContext(NetworkContext);
  if (!ctx) throw new Error("useNetwork outside NetworkProvider");
  return ctx;
}
