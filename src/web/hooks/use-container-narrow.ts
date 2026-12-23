/**
 * Shared narrow/wide container breakpoint hook for World master-detail views
 * (`WorldSimpleView`, `WorldTreeView`, `WorldExplainPanel`).
 *
 * Penguin's side dock is typically narrow (340-680px), where a two-column
 * `SplitPane` cramps both the chat list and detail pane. Keep single-column
 * drill-down (list -> click -> detail with "← 返回列表") active for all normal
 * sidebar widths, and only enable side-by-side `SplitPane` when the World
 * panel itself exceeds half of a typical laptop/desktop viewport (>= 820px on
 * 1440px screens, scaling up to 960px on 1920px screens, e.g. when maximized).
 */
import { useEffect, useState, type RefObject } from "react";

export const WORLD_SPLIT_MIN_WIDTH_PX = 820;
export const WORLD_SPLIT_MAX_THRESHOLD_PX = 960;
export const WORLD_SPLIT_VIEWPORT_RATIO = 0.55;

/** Computes the minimum panel width required to show a side-by-side `SplitPane`. */
export function resolveSplitPaneThresholdPx(viewportWidth?: number): number {
  if (typeof viewportWidth === "number" && Number.isFinite(viewportWidth) && viewportWidth > 0) {
    return Math.min(
      WORLD_SPLIT_MAX_THRESHOLD_PX,
      Math.max(WORLD_SPLIT_MIN_WIDTH_PX, Math.round(viewportWidth * WORLD_SPLIT_VIEWPORT_RATIO)),
    );
  }
  return WORLD_SPLIT_MIN_WIDTH_PX;
}

/** Returns true when a master-detail view should stay in single-column drill-down mode. */
export function shouldUseNarrowMasterDetail(
  containerWidth: number,
  viewportWidth?: number,
): boolean {
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) return true;
  return containerWidth < resolveSplitPaneThresholdPx(viewportWidth);
}

/**
 * Tracks whether the World dock container should use single-column drill-down
 * (`true`) or wide side-by-side `SplitPane` (`false`).
 *
 * Browser mounts start narrow-first (`true`) to prevent a cramped split-pane
 * flash when opening the sidebar; Node SSR renders default to `false` so
 * static markup tests can inspect both panes deterministically.
 */
export function useContainerNarrow(ref: RefObject<HTMLDivElement | null>): boolean {
  const [narrow, setNarrow] = useState<boolean>(() => typeof window !== "undefined");

  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;

    const sync = (width: number) => {
      if (width > 0) {
        const vw = typeof window !== "undefined" ? window.innerWidth : undefined;
        setNarrow(shouldUseNarrowMasterDetail(width, vw));
      }
    };

    sync(el.getBoundingClientRect().width);
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (typeof w === "number") sync(w);
    });
    ro.observe(el);

    const onWindowResize = () => sync(el.getBoundingClientRect().width);
    window.addEventListener("resize", onWindowResize);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", onWindowResize);
    };
  }, [ref]);

  return narrow;
}
