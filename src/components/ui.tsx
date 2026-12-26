// Small building blocks shared by panels and dialogs; their looks are in ui.css.
import { useContext, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { ImportLabelsContext } from "../importLabels";

export function Overlay({ children, width = 460 }: { children: React.ReactNode; width?: number }) {
  return (
    <div className="im-backdrop">
      <div className="im-modal" style={{ width }}>
        {children}
      </div>
    </div>
  );
}

/** A titled card inside a panel; `action` sits at the end of the title row. */
export function Card({ title, action, children }: { title: string; action?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="im-card">
      <div className="im-card-head">
        <h3>{title}</h3>
        {action}
      </div>
      <div className="im-card-body">{children}</div>
    </section>
  );
}

/** A "?" whose explanation shows on hover, focus or a click, like the one in
 * Immage's Preferences (PrefsUI.tsx). The tip is fixed, so no panel clips it. */
export function Help({ label, children }: { label: string; children: React.ReactNode }) {
  const labels = useContext(ImportLabelsContext);
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const tip = useRef<HTMLDivElement>(null);
  const timer = useRef(0);
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  const open = at !== null;
  const close = () => {
    clearTimeout(timer.current);
    setAt(null);
  };
  const show = () => {
    clearTimeout(timer.current);
    const r = button.current?.getBoundingClientRect();
    if (r) setAt({ left: Math.max(8, Math.min(r.left, window.innerWidth - 296)), top: r.bottom + 6 });
  };
  const leave = () => {
    timer.current = window.setTimeout(() => {
      if (document.activeElement !== button.current) setAt(null);
    }, 150);
  };
  useLayoutEffect(() => {
    const r = tip.current?.getBoundingClientRect();
    const anchor = button.current?.getBoundingClientRect();
    if (open && r && anchor && r.bottom > window.innerHeight - 8) {
      setAt((p) => p && { ...p, top: Math.max(8, anchor.top - r.height - 6) });
    }
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.code !== "Escape") return;
      e.stopPropagation();
      close();
    };
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
    };
  }, [open]);
  useEffect(() => () => clearTimeout(timer.current), []);
  return (
    <>
      <button ref={button} type="button" className="im-help" aria-label={labels.help(label)} aria-describedby={open ? id : undefined}
              onMouseEnter={show} onMouseLeave={leave} onFocus={show} onBlur={close} onClick={show}>?</button>
      {at && (
        <div ref={tip} id={id} role="tooltip" className="im-tip" style={at} onMouseEnter={() => clearTimeout(timer.current)} onMouseLeave={leave}>
          {children}
        </div>
      )}
    </>
  );
}

/** A labeled switch; `hint` explains it behind a "?". */
export function Toggle({ label, hint, checked, disabled, onChange }: {
  label: string; hint?: string; checked: boolean; disabled?: boolean; onChange: (v: boolean) => void;
}) {
  const id = useId();
  return (
    <div className="im-toggle">
      <label htmlFor={id}>{label}</label>
      {hint && <Help label={label}>{hint}</Help>}
      <button id={id} type="button" role="switch" aria-checked={checked} disabled={disabled} className="im-switch ms-auto" onClick={() => onChange(!checked)} />
    </div>
  );
}
