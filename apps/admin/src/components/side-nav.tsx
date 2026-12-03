import { CalendarPlus, ClipboardList, LayoutDashboard, LogOut, Settings, Users, type LucideIcon } from "lucide-react";
import { NavLink, useNavigate } from "react-router";
import { request } from "../api.ts";
import { initialsOf, type Session } from "../session.ts";
import { useSessionControls } from "../session-provider.tsx";
import { Brand } from "./brand.tsx";

type Item = { readonly to: string; readonly label: string; readonly Icon: LucideIcon; readonly end?: boolean };

const mainItems: readonly Item[] = [
  { to: "/", label: "Dashboard", Icon: LayoutDashboard, end: true },
  { to: "/protocols", label: "Protocols", Icon: ClipboardList },
  { to: "/patients", label: "Patients", Icon: Users },
  { to: "/apply", label: "Apply Protocol", Icon: CalendarPlus },
];

function NavItem({ item, onNavigate }: { readonly item: Item; readonly onNavigate: () => void }) {
  return (
    <NavLink to={item.to} end={item.end ?? false} className="nav-item" onClick={onNavigate}>
      <item.Icon size={20} aria-hidden="true" />
      {item.label}
    </NavLink>
  );
}

export function SideNav({ session, onNavigate, large = false }: { readonly session: Session; readonly onNavigate: () => void; readonly large?: boolean }) {
  const navigate = useNavigate();
  const { clear } = useSessionControls();

  const logOut = async () => {
    await request("/logout", { method: "POST" });
    clear();
    navigate("/sign-in", { replace: true });
  };

  return (
    <nav aria-label="Main" className={large ? "side-nav side-nav-large" : "side-nav"}>
      <div className="side-nav-top">
        {large ? null : <Brand session={session} />}
        <div className="nav-group">
          {mainItems.map((item) => (
            <NavItem key={item.to} item={item} onNavigate={onNavigate} />
          ))}
        </div>
        {session.role === "ADMIN" ? (
          <div className="nav-group nav-admin">
            <span className="eyebrow">Admin</span>
            <NavItem item={{ to: "/settings", label: "Settings", Icon: Settings }} onNavigate={onNavigate} />
          </div>
        ) : null}
      </div>
      <div className="nav-footer">
        <div className="staff">
          <span className="avatar" aria-hidden="true">{initialsOf(session.name)}</span>
          <div className="staff-text">
            <span className="staff-name">{session.name}</span>
            <span className="staff-role">{session.role}</span>
          </div>
        </div>
        <button type="button" className="nav-item nav-button" onClick={() => void logOut()}>
          <LogOut size={20} aria-hidden="true" />
          Log out
        </button>
      </div>
    </nav>
  );
}
