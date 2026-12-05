import { Outlet, Route, Routes, useLocation } from "react-router";
import { useEffect } from "react";
import { SiteFooter } from "@/components/site-footer";
import { SiteHeader } from "@/components/site-header";
import { AgentPage } from "@/pages/agent";
import { BetaPage } from "@/pages/beta";
import { ComputePage } from "@/pages/compute";
import { ModelsPage } from "@/pages/models";
import { NotFoundPage } from "@/pages/not-found";
import { StorefrontPage } from "@/pages/storefront";

function Layout() {
  const { pathname } = useLocation();
  useEffect(() => {
    window.scrollTo(0, 0);
    document.title = pathname.startsWith("/agent")
      ? "Agent books · Rhizo"
      : pathname.startsWith("/models")
        ? "Models · Rhizo"
        : pathname.startsWith("/compute")
          ? "Compute · Rhizo"
          : pathname.startsWith("/beta")
            ? "Beta (TEE) · Rhizo"
            : "Rhizo · Inference paid per request on Hedera";
  }, [pathname]);
  return (
    <div className="flex min-h-dvh flex-col">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded-md focus:bg-background focus:px-3 focus:py-2 focus:ring-2 focus:ring-ring"
      >
        Skip to content
      </a>
      <SiteHeader />
      <main id="main" className="flex-1">
        <Outlet />
      </main>
      <SiteFooter />
    </div>
  );
}

export function App() {
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<StorefrontPage />} />
        <Route path="models" element={<ModelsPage />} />
        <Route path="agent" element={<AgentPage />} />
        <Route path="compute" element={<ComputePage />} />
        <Route path="beta" element={<BetaPage />} />
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  );
}
