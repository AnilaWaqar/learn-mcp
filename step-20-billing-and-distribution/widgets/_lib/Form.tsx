// Form: labelled fields and one primary action, with a status line that
// screen readers announce.
//
// A <div>, not a <form>: the host's iframe is sandboxed without allow-forms,
// so a form submit would be blocked and never fire. The action button calls
// its handler directly. Whatever the button does goes back to the server as
// a tool call through the host, which checks the caller again: the form
// itself decides nothing (book lesson 20.4).
import type { ReactNode } from "react";
import { Panel, type PanelProps } from "./Panel";

export interface FormProps extends PanelProps {
  children: ReactNode;
  actions: ReactNode;
  status?: ReactNode;
}

export function Form({ title, caption, children, actions, status }: FormProps) {
  return (
    <Panel title={title} caption={caption} className="w-form">
      {children}
      <div className="w-footer">
        {actions}
        <div role="status" aria-live="polite">
          {status}
        </div>
      </div>
    </Panel>
  );
}

export function Field({ id, label, hint, children }: { id: string; label: string; hint?: string | null; children: ReactNode }) {
  return (
    <div className="w-field">
      <label htmlFor={id}>{label}</label>
      {children}
      {hint ? <p className="w-hint muted">{hint}</p> : null}
    </div>
  );
}

export function PrimaryButton({
  label,
  busyLabel,
  busy = false,
  disabled = false,
  onClick,
}: {
  label: string;
  busyLabel?: string;
  busy?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button type="button" className="w-primary" disabled={disabled || busy} onClick={onClick}>
      {busy ? (busyLabel ?? `${label}…`) : label}
    </button>
  );
}
