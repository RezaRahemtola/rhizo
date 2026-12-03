import { MoonIcon, SunIcon } from "lucide-react";
import { Link, NavLink } from "react-router";
import { Logo } from "@/components/logo";
import { NetworkSwitcher } from "@/components/network-switcher";
import { Button } from "@/components/ui/button";
import { API_URL } from "@/lib/api";
import { useTheme } from "@/lib/theme";
import { cn } from "@/lib/utils";

const navCls = ({ isActive }: { isActive: boolean }) =>
  cn(
    "rounded-md px-2.5 py-1.5 text-sm font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none",
    isActive ? "text-foreground" : "text-muted-foreground hover:text-foreground",
  );

export function SiteHeader() {
  const [theme, setTheme] = useTheme();
  return (
    <header className="sticky top-0 z-40 border-b bg-background/80 backdrop-blur supports-[backdrop-filter]:bg-background/65">
      <div className="mx-auto flex h-14 max-w-6xl items-center gap-2 px-4 sm:gap-4 sm:px-6">
        <Link to="/" className="flex items-center gap-2 rounded-md focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none">
          <Logo />
          <span className="hidden text-[15px] font-semibold tracking-tight min-[420px]:inline">Rhizo</span>
        </Link>
        <nav aria-label="Main" className="flex items-center">
          <NavLink to="/" end className={navCls}>
            Store
          </NavLink>
          <NavLink to="/agent" className={navCls}>
            Agent
          </NavLink>
          <a href={`${API_URL}/llms.txt`} target="_blank" rel="noreferrer" className={cn(navCls({ isActive: false }), "hidden sm:inline-flex")}>
            llms.txt
          </a>
        </nav>
        <div className="ml-auto flex shrink-0 items-center gap-1 sm:gap-2">
          <NetworkSwitcher />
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
