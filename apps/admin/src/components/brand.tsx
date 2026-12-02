import { Plus } from "lucide-react";
import { Link } from "react-router";
import type { Session } from "../session.ts";

export function Brand({ session, compact = false }: { readonly session: Session; readonly compact?: boolean }) {
  return (
    <Link to="/" className={compact ? "brand brand-compact" : "brand"}>
      <span className="brand-mark" aria-hidden="true">
        <Plus size={compact ? 19 : 21} strokeWidth={2.4} />
      </span>
      <span className="brand-text">
        <span className="brand-name">MedTrack</span>
        {compact ? null : <span className="brand-clinic">{session.clinicName}</span>}
      </span>
    </Link>
  );
}
