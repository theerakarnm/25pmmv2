import { Menu, X } from "lucide-react";
import { useEffect, useState } from "react";
import { Outlet, useLocation } from "react-router";
import type { Session } from "../session.ts";
import { Brand } from "./brand.tsx";
import { SideNav } from "./side-nav.tsx";

export function AppShell({ session }: { readonly session: Session }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const closeMenu = () => setMenuOpen(false);
  const { pathname } = useLocation();

  useEffect(() => setMenuOpen(false), [pathname]);

  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [menuOpen]);

  return (
    <div className="shell">
      <header className="topbar">
        <Brand session={session} compact />
        <button type="button" className="icon-btn" aria-label="Open menu" aria-expanded={menuOpen} aria-controls="mobile-menu" onClick={() => setMenuOpen(true)}>
          <Menu size={22} aria-hidden="true" />
        </button>
      </header>
      <aside className="sidebar">
        <SideNav session={session} onNavigate={closeMenu} />
      </aside>
      {menuOpen ? (
        <div id="mobile-menu" className="mobile-menu" role="dialog" aria-modal="true" aria-label="Menu">
          <div className="topbar topbar-menu">
            <Brand session={session} compact />
            <button type="button" className="icon-btn" aria-label="Close menu" autoFocus onClick={closeMenu}>
              <X size={22} aria-hidden="true" />
            </button>
          </div>
          <SideNav session={session} onNavigate={closeMenu} large />
        </div>
      ) : null}
      <main className="content">
        <Outlet context={session} />
      </main>
    </div>
  );
}
