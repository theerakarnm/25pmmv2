import { Plus } from "lucide-react";
import type { ReactNode } from "react";

export function AuthLayout({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <main className="page-center">
      <div className="auth-card">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            <Plus size={21} strokeWidth={2.4} />
          </span>
          <span className="brand-name">MedTrack</span>
        </div>
        <h1 className="auth-title">{title}</h1>
        {children}
      </div>
    </main>
  );
}
