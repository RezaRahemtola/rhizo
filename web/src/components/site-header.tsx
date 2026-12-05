import { MoonIcon, SunIcon } from "lucide-react";
import { Link, NavLink, useLocation } from "react-router";
import { Logo } from "@/components/logo";
import { NetworkSwitcher } from "@/components/network-switcher";
import { Button } from "@/components/ui/button";
import { useTheme } from "@/lib/theme";
import { cn } from "@/lib/utils";

const navCls = ({ isActive }: { isActive: boolean }) =>
  cn(
    "rounded-md px-1.5 py-1.5 sm:px-2.5 text-sm font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none",
    isActive ? "text-foreground" : "text-muted-foreground hover:text-foreground",
  );

export function SiteHeader() {
  const [theme, setTheme] = useTheme();
  // The beta page is pinned to mainnet.
  const beta = useLocation().pathname.startsWith("/beta");
  return (
    <header className="sticky top-0 z-40 border-b bg-background/80 backdrop-blur supports-[backdrop-filter]:bg-background/65">
      <div className="mx-auto flex h-14 max-w-6xl items-center gap-1 px-3 sm:gap-4 sm:px-6">
        <Link to="/" className="flex items-center gap-2 rounded-md focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none">
          <Logo />
          <span className="hidden text-[15px] font-semibold tracking-tight min-[420px]:inline">Rhizo</span>
        </Link>
        <nav aria-label="Main" className="flex items-center">
          <NavLink to="/" end className={navCls}>
            Store
          </NavLink>
          <NavLink to="/models" className={navCls}>
            Models
          </NavLink>
          <NavLink to="/agent" className={navCls}>
            Agent
          </NavLink>
          <NavLink to="/beta" className={(s) => cn(navCls(s), "inline-flex items-center gap-1.5")}>
            Beta
            <span className="hidden rounded border px-1 py-px font-mono text-[10px] leading-none font-medium text-muted-foreground min-[480px]:inline">TEE</span>
          </NavLink>
        </nav>
        <div className="ml-auto flex shrink-0 items-center gap-1 sm:gap-2">
          {!beta && <NetworkSwitcher />}
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
            onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
          >
            {theme === "dark" ? <SunIcon /> : <MoonIcon />}
          </Button>
        </div>
      </div>
    </header>
  );
}
