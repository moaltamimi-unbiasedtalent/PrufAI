import { useEffect, useReducer } from "react";
import type { CandidateAssignment } from "./api";
import { assignmentView } from "./assignment-view";

// Reevaluate a snapshot locally. Neither a boundary nor restoring a hidden tab
// should fetch an assignment or create an attempt.
export function useAssignmentViews(assignments: CandidateAssignment[]) {
  const [, update] = useReducer((tick: number) => tick + 1, 0);
  const now = Date.now();
  const views = assignments.map((row) => assignmentView(row, now));
  const nextChange = views.reduce(
    (first, view) => Math.min(first, view.nextChange ?? Infinity),
    Infinity,
  );

  useEffect(() => {
    if (!assignments.length) return;

    // One timer for the next boundary, capped at the browser timeout limit.
    const timer = Number.isFinite(nextChange)
      ? window.setTimeout(
          update,
          Math.min(2147483647, Math.max(0, nextChange - Date.now())),
        )
      : undefined;
    document.addEventListener("visibilitychange", update);
    window.addEventListener("pageshow", update);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", update);
      window.removeEventListener("pageshow", update);
    };
  }, [assignments.length, now, nextChange]);

  return views;
}
