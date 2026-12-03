import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import { App } from "./App";
import { TooltipProvider } from "./components/ui/tooltip";
import { NetworkProvider } from "./lib/network";
import "./index.css";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: { refetchInterval: 15_000, staleTime: 10_000, retry: 2, refetchOnWindowFocus: true },
  },
});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <NetworkProvider>
          <TooltipProvider delayDuration={150}>
            <App />
          </TooltipProvider>
        </NetworkProvider>
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
);
