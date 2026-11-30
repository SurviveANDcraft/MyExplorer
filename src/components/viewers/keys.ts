/**
 * Viewers inside Quick Look get first say on keys (before ←/→ browse and Esc close), so a
 * viewer with its own selection — a sheet cell, say — can use them. Return true when handled.
 */
export const lookKeys = new Set<(e: KeyboardEvent) => boolean>();
