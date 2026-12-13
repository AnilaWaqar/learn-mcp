// The frame every library component sits in, and the props they all share.
//
// Every component takes an optional `title` (a short heading) and `caption`
// (one sentence that says what it shows, in words, so nothing is shown by
// colour or shape alone). The data props differ by component. Keeping this
// one shape is what lets the dashboard (step 19) put any mix of them on one
// screen.
import type { ReactNode } from "react";
import "./lib.css";

export interface PanelProps {
  title?: string;
  caption?: string;
}

export function Panel({ title, caption, className, children }: PanelProps & { className?: string; children: ReactNode }) {
  return (
    <section className={className ? `w-panel ${className}` : "w-panel"} aria-label={title}>
      {title ? <h2 className="w-title">{title}</h2> : null}
      {children}
      {caption ? <p className="w-caption muted">{caption}</p> : null}
    </section>
  );
}

// The three states before a widget has data to show, worded the same way in
// every widget. Text from a tool result is shown as React text, never as
// HTML, so a name holding page code can't run (book lesson 20.7).
export function Loading({ what }: { what: string }) {
  return <p className="widget muted">Loading {what}…</p>;
}

export function Failed({ message }: { message: string }) {
  return (
    <p className="widget error" role="alert">
      {message}
    </p>
  );
}

export function Empty({ message }: { message: string }) {
  return <p className="widget muted">{message}</p>;
}
