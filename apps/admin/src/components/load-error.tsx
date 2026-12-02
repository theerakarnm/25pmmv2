import { AlertTriangle, RefreshCw } from "lucide-react";

export function LoadError({ thing, onRetry }: { readonly thing: string; readonly onRetry: () => void }) {
  return (
    <div className="state-panel" role="alert">
      <span className="state-icon state-icon-error" aria-hidden="true">
        <AlertTriangle size={26} />
      </span>
      <h2>Couldn't load {thing}</h2>
      <p>Check the internet connection, then try again. Nothing was changed.</p>
      <button type="button" className="btn btn-outline" onClick={onRetry}>
        <RefreshCw size={16} aria-hidden="true" />
        Try again
      </button>
    </div>
  );
}
