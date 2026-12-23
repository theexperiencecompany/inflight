import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";

/** A row that scrolls sideways when it does not fit, fading only the edges that have more behind them. */
export function ScrollRow({ label, children }: { label: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState({ left: false, right: false });
  const measure = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const left = el.scrollLeft > 1;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setMore((m) => (m.left === left && m.right === right ? m : { left, right }));
  }, []);
  // The blocks change width with the data, not only with the window.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const sizes = new ResizeObserver(measure);
    for (const node of [el, ...el.children]) sizes.observe(node);
    return () => sizes.disconnect();
  });
  return (
    <div
      ref={ref}
      className={`tb-scroll${more.left ? " more-left" : ""}${more.right ? " more-right" : ""}`}
      role="group"
      aria-label={label}
      // Focusable only when there is something to scroll to, so the arrow keys can reach it.
      tabIndex={more.left || more.right ? 0 : -1}
      onScroll={measure}
    >
      {children}
    </div>
  );
}
