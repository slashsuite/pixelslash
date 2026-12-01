/** An org's projects as its page lists them: each top-level project, then its subprojects. */

type Node = { id: string; name: string; parentProjectId: string | null; defaultBranch: string };

/**
 * `projects` (already in name order) with each subproject right after its parent, given its
 * parent's name and default branch: a subproject's own column is never the one acted on.
 */
export function nestProjects<P extends Node>(projects: P[]): (P & { parentName: string | null })[] {
  // Copies: the caller's rows are left as they were.
  const nested: (P & { parentName: string | null })[] = [];
  for (const top of projects.filter((p) => p.parentProjectId === null)) {
    nested.push({ ...top, parentName: null });
    for (const sub of projects.filter((p) => p.parentProjectId === top.id))
      nested.push({ ...sub, defaultBranch: top.defaultBranch, parentName: top.name });
  }
  return nested;
}
