import { useQuery } from "@tanstack/react-query";
import { createContext, useContext } from "react";
import { accountBalance, api, type Api, type Env, topicMessages } from "./api";
import { useNetwork } from "./network";

const ApiContext = createContext<Api>(api);

/** Scopes every API hook below it to one Rhizo backend. */
export const ApiProvider = ApiContext;

export function useApi(): Api {
  return useContext(ApiContext);
}

export function useSummary() {
  const a = useApi();
  const { env, info } = useNetwork();
  return useQuery({ queryKey: [a.base, "summary", env], queryFn: () => a.summary(env), enabled: !!info });
}

export function useModels() {
  const a = useApi();
  return useQuery({ queryKey: [a.base, "models"], queryFn: a.models, refetchInterval: 60_000 });
}

export function useDecisions(limit = 25) {
  const a = useApi();
  const { env, info } = useNetwork();
  return useQuery({ queryKey: [a.base, "decisions", env, limit], queryFn: () => a.decisions(env, limit), enabled: !!info });
}

export function useTreasuryFor(env: Env, enabled: boolean) {
  const a = useApi();
  return useQuery({ queryKey: [a.base, "treasury", env], queryFn: () => a.treasury(env), enabled, refetchInterval: 60_000 });
}

export function useTreasury() {
  const { env, info } = useNetwork();
  return useTreasuryFor(env, !!info);
}

/** Mirror node reads: keyed by the mirror base, not the API. */
export function useTopicMessages(topic: string | undefined, limit = 25) {
  const { mirrorBase } = useNetwork();
  return useQuery({
    queryKey: [mirrorBase, "topic", topic, limit],
    queryFn: () => topicMessages(mirrorBase, topic!, limit),
    enabled: !!topic,
  });
}

export function useAccountBalance() {
  const { network, mirrorBase } = useNetwork();
  const account = network?.account;
  return useQuery({
    queryKey: [mirrorBase, "balance", account],
    queryFn: () => accountBalance(mirrorBase, account!),
    enabled: !!account,
  });
}

export function useGasDetails(env: Env, enabled: boolean) {
  const a = useApi();
  return useQuery({ queryKey: [a.base, "gas", env], queryFn: () => a.gas(env), enabled, staleTime: 60_000 });
}

export function useBaseBalance(env: Env) {
  const a = useApi();
  return useQuery({
    queryKey: [a.base, "balances", env],
    queryFn: async () => (await a.balances(env)).base,
    enabled: env === "mainnet",
    refetchInterval: 60_000,
  });
}

export function usePnl(env: Env, includeSetup: boolean, enabled: boolean) {
  const a = useApi();
  return useQuery({ queryKey: [a.base, "pnl", env, includeSetup], queryFn: () => a.pnl(env, includeSetup), enabled, staleTime: 15_000 });
}

export function useTeeAttestation() {
  const a = useApi();
  return useQuery({ queryKey: [a.base, "tee", "attestation"], queryFn: a.teeAttestation, retry: 1 });
}

export function useTeeStatus(enabled: boolean) {
  const a = useApi();
  return useQuery({ queryKey: [a.base, "tee", "status"], queryFn: a.tee, enabled, retry: 1 });
}
