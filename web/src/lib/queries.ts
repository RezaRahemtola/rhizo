import { useQuery } from "@tanstack/react-query";
import { accountBalance, api, type Env, topicMessages } from "./api";
import { useNetwork } from "./network";

export function useSummary() {
  const { env, info } = useNetwork();
  return useQuery({ queryKey: ["summary", env], queryFn: () => api.summary(env), enabled: !!info });
}

export function useModels() {
  return useQuery({ queryKey: ["models"], queryFn: api.models, refetchInterval: 60_000 });
}

export function useDecisions(limit = 25) {
  const { env, info } = useNetwork();
  return useQuery({ queryKey: ["decisions", env, limit], queryFn: () => api.decisions(env, limit), enabled: !!info });
}

export function useTreasury() {
  const { env, info } = useNetwork();
  return useQuery({ queryKey: ["treasury", env], queryFn: () => api.treasury(env), enabled: !!info && env === "mainnet", refetchInterval: 60_000 });
}

export function useTopicMessages(topic: string | undefined, limit = 25) {
  const { mirrorBase } = useNetwork();
  return useQuery({
    queryKey: ["topic", mirrorBase, topic, limit],
    queryFn: () => topicMessages(mirrorBase, topic!, limit),
    enabled: !!topic,
  });
}

export function useAccountBalance() {
  const { network, mirrorBase } = useNetwork();
  const account = network?.account;
  return useQuery({
    queryKey: ["balance", mirrorBase, account],
    queryFn: () => accountBalance(mirrorBase, account!),
    enabled: !!account,
  });
}

export function useGasDetails(env: Env, enabled: boolean) {
  return useQuery({ queryKey: ["gas", env], queryFn: () => api.gas(env), enabled, staleTime: 60_000 });
}

export function useBaseBalance(env: Env) {
  return useQuery({ queryKey: ["balances", env], queryFn: async () => (await api.balances(env)).base, enabled: env === "mainnet", refetchInterval: 60_000 });
}

export function usePnl(env: Env, includeSetup: boolean, enabled: boolean) {
  return useQuery({ queryKey: ["pnl", env, includeSetup], queryFn: () => api.pnl(env, includeSetup), enabled, staleTime: 15_000 });
}
