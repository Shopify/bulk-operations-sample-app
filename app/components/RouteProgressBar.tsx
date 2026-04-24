import { useEffect, useState } from "react";
import { useNavigation, useRevalidator } from "react-router";

/**
 * Thin indeterminate progress bar pinned to the top of the viewport.
 * Becomes visible whenever a React Router navigation is in flight or
 * the loader is revalidating, and also whenever any `<s-link>` inside
 * the app nav is clicked (those links do full-document navigations
 * outside React Router's control, so we listen for the click ourselves
 * and show the bar optimistically).
 *
 * A short `GRACE_MS` delay before showing avoids flashing on instant
 * navigations. A `MIN_VISIBLE_MS` floor keeps the bar up just long
 * enough to actually register visually on fast ones.
 *
 * Mount once at the root of the app (inside the `<AppProvider>` in
 * `app/routes/app.tsx`). No props — it picks up all state from
 * react-router hooks + a document-level click listener.
 */
const GRACE_MS = 120;
const MIN_VISIBLE_MS = 400;
// Upper bound on how long we trust an `<s-link>` click \u2014 if the full
// nav never happens (user hit stop, link was prevented, etc.) we stop
// showing the bar so it doesn't hang forever.
const S_LINK_TIMEOUT_MS = 8000;

export function RouteProgressBar() {
  const navigation = useNavigation();
  const revalidator = useRevalidator();
  const [sLinkPending, setSLinkPending] = useState(false);

  // Treat any non-idle navigation OR active revalidation OR recent
  // s-link click as "something is happening".
  const rawPending =
    navigation.state !== "idle" ||
    revalidator.state === "loading" ||
    sLinkPending;

  // Debounced pending: don't show for the first GRACE_MS (instant
  // navigations feel better without a flash), hold for at least
  // MIN_VISIBLE_MS after the raw pending drops (sub-GRACE_MS nav should
  // still blink the bar so the user gets feedback).
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (!rawPending) {
      // Schedule hide after the min-visible floor. Keep it simple: if
      // `visible` is already true, hold it; otherwise stay hidden.
      if (!visible) return;
      const id = setTimeout(() => setVisible(false), MIN_VISIBLE_MS);
      return () => clearTimeout(id);
    }
    // rawPending went true \u2014 after the grace period, show it.
    const id = setTimeout(() => setVisible(true), GRACE_MS);
    return () => clearTimeout(id);
  }, [rawPending, visible]);

  // Listen for `<s-link>` clicks anywhere in the document. These cause
  // full-document nav outside React Router, so `useNavigation()` never
  // sees them \u2014 but the user still waits for the admin to round-trip
  // and a progress indicator is exactly what's needed.
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      const target = e.target as Element | null;
      if (!target) return;
      const link =
        target.closest?.("s-link, s-app-nav s-link") ??
        target.closest?.("s-link");
      if (!link) return;
      // Ignore clicks with modifier keys (new tab / new window) \u2014 the
      // current page isn't about to change.
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) {
        return;
      }
      setSLinkPending(true);
      // Auto-release so the bar doesn't stay up forever if the nav
      // never completes (user clicks Stop in the admin host, etc.).
      setTimeout(() => setSLinkPending(false), S_LINK_TIMEOUT_MS);
    };
    document.addEventListener("click", onClick, { capture: true });
    return () => {
      document.removeEventListener("click", onClick, { capture: true });
    };
  }, []);

  // If a real navigation picks up after the s-link click, the existing
  // `navigation.state` path will keep the bar visible; we can let the
  // s-link flag expire naturally.

  return (
    <>
      <style>{`
        @keyframes route-progress-indeterminate {
          0%   { transform: translateX(-100%); }
          50%  { transform: translateX(40%); }
          100% { transform: translateX(200%); }
        }
        .route-progress-root {
          position: fixed;
          top: 0;
          left: 0;
          right: 0;
          height: 3px;
          z-index: 10000;
          pointer-events: none;
          overflow: hidden;
          background: rgba(0, 0, 0, 0.04);
          opacity: 0;
          transition: opacity 150ms ease-out;
        }
        .route-progress-root[data-visible="true"] {
          opacity: 1;
        }
        .route-progress-root__bar {
          position: absolute;
          top: 0;
          bottom: 0;
          left: 0;
          width: 40%;
          background: linear-gradient(
            90deg,
            rgba(0, 119, 204, 0),
            rgb(0, 119, 204) 50%,
            rgba(0, 119, 204, 0)
          );
          animation: route-progress-indeterminate 1.2s ease-in-out infinite;
        }
      `}</style>
      <div
        className="route-progress-root"
        data-visible={visible ? "true" : "false"}
        role="progressbar"
        aria-hidden={!visible}
        aria-label="Loading"
      >
        <div className="route-progress-root__bar" />
      </div>
    </>
  );
}
