import type { WorkspaceSummary } from '@api-lab/api-types';

export function filterWorkspaces(
  workspaces: WorkspaceSummary[],
  query: string
): WorkspaceSummary[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return workspaces;
  return workspaces.filter((w) => w.name.toLowerCase().includes(trimmed));
}

export function getWorkspaceInitials(name: string): string {
  const trimmed = (name || '').trim();
  if (!trimmed) return 'WS';
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length >= 2) {
    return (words[0][0] + words[1][0]).toUpperCase();
  }
  return trimmed.slice(0, 2).toUpperCase();
}

export function sortWorkspaces(
  workspaces: WorkspaceSummary[],
  _activeId?: string | null,
  favoriteIds: string[] = []
): WorkspaceSummary[] {
  return [...workspaces].sort((a, b) => {
    // 1. Favorites next
    const aFav = favoriteIds.includes(a.id);
    const bFav = favoriteIds.includes(b.id);
    if (aFav && !bFav) return -1;
    if (!aFav && bFav) return 1;

    // 2. Alphabetical (keep in natural location, don't pin active to top)
    return a.name.localeCompare(b.name);
  });
}

/**
 * Splits a workspace's member previews into the avatars to draw and the
 * "+N" remainder. `memberCount` is the true total (previews are capped).
 */
export function getMemberAvatarStack<T>(
  members: T[],
  memberCount: number,
  max = 5
): { shown: T[]; overflow: number } {
  const shown = members.slice(0, Math.max(0, max));
  const total = Math.max(memberCount, members.length);
  return { shown, overflow: Math.max(0, total - shown.length) };
}

/**
 * Pairs each workspace from the session list with its overview stats (if
 * loaded). The session list stays the source of truth for which rows exist.
 */
export function attachWorkspaceOverviews<W extends { id: string }, O extends { id: string }>(
  workspaces: W[],
  overviews: O[] | undefined
): Array<{ workspace: W; overview: O | null }> {
  const byId = new Map((overviews ?? []).map((o) => [o.id, o]));
  return workspaces.map((workspace) => ({ workspace, overview: byId.get(workspace.id) ?? null }));
}
