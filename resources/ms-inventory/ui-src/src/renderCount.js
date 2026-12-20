import { useEffect } from "react";

// dev:ui only: counts how many times a component committed, so "the grid is not re-rendered on pointer move" can be read from the
// harness (no UI test runner, ruling 11). In the game build `import.meta.env.DEV` is false, the hook is an empty function and the
// counters are never written.
export const renderCounts = {};

function bump(name) { renderCounts[name] = (renderCounts[name] ?? 0) + 1; }

export const useRenderCount = import.meta.env.DEV ? name => { useEffect(() => { bump(name); }); } : () => {};

export function resetRenderCounts() { for (const name of Object.keys(renderCounts)) delete renderCounts[name]; }
