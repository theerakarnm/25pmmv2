import type { ReactNode } from "react";
import { LoadError } from "./load-error.tsx";

export type ListState = { readonly kind: "loading" } | { readonly kind: "error" } | { readonly kind: "ready" };

type Props = {
  readonly thing: string;
  readonly state: ListState;
  readonly header: ReactNode;
  readonly toolbar?: ReactNode;
  readonly empty: ReactNode;
  readonly onRetry: () => void;
  // Rows already shown. Kept visible when a later load fails, and while a reload runs.
  readonly rows: readonly ReactNode[];
};

function SkeletonRows() {
  return (
    <div aria-hidden="true">
      {[70, 55, 80, 62].map((width) => (
        <div key={width} className="skeleton-row">
          <span className="skeleton-avatar" />
          <span className="skeleton-lines">
            <span className="skeleton-line" style={{ width: `${width}%` }} />
            <span className="skeleton-line skeleton-line-short" />
          </span>
          <span className="skeleton-pill" />
        </div>
      ))}
    </div>
  );
}

export function ListFrame({ thing, state, header, toolbar, empty, onRetry, rows }: Props) {
  const hasRows = rows.length > 0;
  return (
    <section className="list-frame">
      <div className="list-header">{header}</div>
      {toolbar === undefined ? null : <div className="list-toolbar">{toolbar}</div>}
      {state.kind === "error" && hasRows ? (
        <div className="list-banner" role="alert">
          <span>Couldn't load {thing}. Showing what was loaded before. Nothing was changed.</span>
          <button type="button" className="btn btn-outline btn-sm" onClick={onRetry}>
            Try again
          </button>
        </div>
      ) : null}
      {state.kind === "loading" && !hasRows ? (
        <>
          <SkeletonRows />
          <p role="status" className="list-loading">Loading {thing}…</p>
        </>
      ) : null}
      {state.kind === "error" && !hasRows ? <LoadError thing={thing} onRetry={onRetry} /> : null}
      {state.kind === "ready" && !hasRows ? empty : null}
      {hasRows ? <ul className="list-rows">{rows.map((row, index) => <li key={index}>{row}</li>)}</ul> : null}
    </section>
  );
}
