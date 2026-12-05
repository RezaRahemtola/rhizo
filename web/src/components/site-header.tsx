import { MenuIcon, MoonIcon, SunIcon } from "lucide-react";
import { useState } from "react";
import { Link, NavLink, useLocation } from "react-router";
import { Logo } from "@/components/logo";
import { NetworkSwitcher } from "@/components/network-switcher";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { useTheme } from "@/lib/theme";
import { cn } from "@/lib/utils";

const navCls = ({ isActive }: { isActive: boolean }) =>
  cn(
    "rounded-md px-1.5 py-1.5 sm:px-2.5 text-sm font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none",
    isActive ? "text-foreground" : "text-muted-foreground hover:text-foreground",
  );

interface NavItem {
  to: string;
  label: string;
  end?: boolean;
  badge?: string;
}

// Single source for the desktop links and the mobile drawer.
const NAV_ITEMS: NavItem[] = [
  { to: "/models", label: "Models" },
  { to: "/agent", label: "Agent" },
  { to: "/compute", label: "Compute" },
  { to: "/beta", label: "Beta", badge: "TEE" },
];

const badgeCls = "rounded border px-1 py-px font-mono text-[10px] leading-none font-medium text-muted-foreground";

export function SiteHeader() {
  const [theme, setTheme] = useTheme();
  const [menuOpen, setMenuOpen] = useState(false);
  // The beta and compute pages are pinned to mainnet.
  const { pathname } = useLocation();
  const pinned = pathname.startsWith("/beta") || pathname.startsWith("/compute");
  return (
    <header className="sticky top-0 z-40 border-b bg-background/80 backdrop-blur supports-[backdrop-filter]:bg-background/65">
      <div className="mx-auto flex h-14 max-w-6xl items-center gap-1 px-3 sm:gap-4 sm:px-6">
        <Link to="/" aria-label="Rhizo home" className="flex items-center gap-2 rounded-md focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none">
          <Logo />
          <span className="text-[15px] font-semibold tracking-tight">Rhizo</span>
        </Link>
        <nav aria-label="Main" className="hidden items-center md:flex">
          {NAV_ITEMS.map((item) => (
            <NavLink key={item.to} to={item.to} end={item.end} className={(s) => cn(navCls(s), "inline-flex items-center gap-1.5")}>
              {item.label}
              {item.badge && <span className={badgeCls}>{item.badge}</span>}
            </NavLink>
          ))}
        </nav>
        <div className="ml-auto flex shrink-0 items-center gap-1 sm:gap-2">
          {!pinned && <NetworkSwitcher className="max-md:hidden" />}
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
            onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
          >
            {theme === "dark" ? <SunIcon /> : <MoonIcon />}
          </Button>
          <Sheet open={menuOpen} onOpenChange={setMenuOpen}>
            <SheetTrigger asChild>
              <Button variant="ghost" size="icon-sm" aria-label="Open menu" className="cursor-pointer md:hidden">
                <MenuIcon />
              </Button>
            </SheetTrigger>
            <SheetContent className="md:hidden">
              <SheetTitle className="text-[15px] font-semibold tracking-tight">Menu</SheetTitle>
              <SheetDescription className="sr-only">Site navigation</SheetDescription>
              <nav aria-label="Mobile" className="-mx-2 flex flex-col gap-1">
                {NAV_ITEMS.map((item) => (
                  <NavLink
                    key={item.to}
                    to={item.to}
                    end={item.end}
                    onClick={() => setMenuOpen(false)}
                    className={({ isActive }) =>
                      cn(
                        "flex min-h-11 items-center justify-between rounded-md px-3 text-base font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none",
                        isActive ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent/50 hover:text-foreground",
                      )
                    }
                  >
                    {item.label}
                    {item.badge && <span className={badgeCls}>{item.badge}</span>}
                  </NavLink>
                ))}
              </nav>
              {!pinned && <NetworkSwitcher className="mt-auto h-10 self-start [&_button]:px-4 [&_button]:text-sm" />}
            </SheetContent>
          </Sheet>
        </div>
      </div>
    </header>
  );
}
