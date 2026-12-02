import type { WorkspaceEndpointSummary } from '@api-lab/api-types';
import { formatEndpointSummaryTarget } from './workflowSchema.ts';

export interface SearchableWorkflowNodeItem {
  type: string;
  label: string;
  desc: string;
}

export interface HighlightSegment {
  text: string;
  matched: boolean;
}

/**
 * Splits a search query into unique, lowercased whitespace-delimited tokens.
 * Example: "  Client   Login client " -> ["client", "login"]
 */
export function tokenizeSearchQuery(query: string): string[] {
  const raw = query.trim().toLowerCase();
  if (!raw) return [];
  return Array.from(new Set(raw.split(/\s+/).filter(Boolean)));
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Splits display text into matched / unmatched segments for safe token highlighting.
 */
export function splitTextByTokens(
  text: string,
  tokens: readonly string[]
): HighlightSegment[] {
  if (!text) return [];
  const cleanTokens = Array.from(
    new Set(tokens.map((t) => t.trim()).filter(Boolean))
  ).sort((a, b) => b.length - a.length);

  if (cleanTokens.length === 0) {
    return [{ text, matched: false }];
  }

  const re = new RegExp(`(${cleanTokens.map(escapeRegExp).join('|')})`, 'gi');
  const parts = text.split(re);
  const lowerSet = new Set(cleanTokens.map((t) => t.toLowerCase()));

  const segments: HighlightSegment[] = [];
  for (const part of parts) {
    if (!part) continue;
    segments.push({
      text: part,
      matched: lowerSet.has(part.toLowerCase()),
    });
  }
  return segments;
}

/**
 * Searches built-in workflow nodes using SQL-style multi-token OR matching:
 * `LIKE %token1% OR LIKE %token2%`, ranked by number of matched tokens descending.
 */
export function searchWorkflowNodes<T extends SearchableWorkflowNodeItem>(
  items: readonly T[],
  query: string
): T[] {
  const tokens = tokenizeSearchQuery(query);
  if (tokens.length === 0) return [...items];

  const fullQuery = query.trim().toLowerCase();
  const scored: Array<{ item: T; matchedCount: number; score: number; index: number }> = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const label = item.label.toLowerCase();
    const desc = item.desc.toLowerCase();
    const type = item.type.toLowerCase();

    let matchedCount = 0;
    let score = 0;

    if (label === fullQuery) score += 100;
    else if (label.startsWith(fullQuery)) score += 60;
    else if (label.includes(fullQuery)) score += 40;

    for (const token of tokens) {
      const inLabel = label.includes(token);
      const inDesc = desc.includes(token);
      const inType = type.includes(token);
      if (inLabel || inDesc || inType) {
        matchedCount++;
        if (label === token) score += 40;
        else if (label.startsWith(token)) score += 28;
        else if (inLabel) score += 20;
        if (inType) score += 12;
        if (inDesc) score += 8;
      }
    }

    if (matchedCount > 0) {
      scored.push({ item, matchedCount, score, index: i });
    }
  }

  scored.sort((a, b) => {
    if (b.matchedCount !== a.matchedCount) return b.matchedCount - a.matchedCount;
    if (b.score !== a.score) return b.score - a.score;
    return a.index - b.index;
  });

  return scored.map((entry) => entry.item);
}

/**
 * Searches workspace endpoints using multi-token OR semantics:
 * e.g. `"client login"` matches any endpoint containing `client` OR `login` across
 * name, URL/service target, collection name, protocol, or summary.
 * Results matching ALL tokens rank highest, followed by partial token matches.
 */
export function searchWorkspaceEndpoints(
  endpoints: readonly WorkspaceEndpointSummary[],
  query: string,
  protocolFilter: 'all' | 'http' | 'grpc' | 'fix' = 'all'
): WorkspaceEndpointSummary[] {
  const protocolMatched =
    protocolFilter === 'all'
      ? endpoints
      : endpoints.filter((ep) => ep.protocol === protocolFilter);

  const tokens = tokenizeSearchQuery(query);
  if (tokens.length === 0) return [...protocolMatched];

  const fullQuery = query.trim().toLowerCase();
  const scored: Array<{
    ep: WorkspaceEndpointSummary;
    matchedCount: number;
    score: number;
  }> = [];

  for (const ep of protocolMatched) {
    const name = (ep.name || '').toLowerCase();
    const target = formatEndpointSummaryTarget(ep).toLowerCase();
    const collection = (ep.collection_name || '').toLowerCase();
    const folderPathText = Array.isArray(ep.folder_path)
      ? ep.folder_path.join(' / ').toLowerCase()
      : '';
    const protocol = (ep.protocol || '').toLowerCase();
    const streamType = String(ep.config?.stream_type || '').toLowerCase();
    const summary = String(
      ep.config?.summary || ep.config?.specification?.summary || ''
    ).toLowerCase();

    const combined = `${name} ${target} ${collection} ${folderPathText} ${protocol} ${streamType} ${summary}`;

    let matchedCount = 0;
    let score = 0;

    if (name === fullQuery) score += 100;
    else if (name.startsWith(fullQuery)) score += 60;
    else if (combined.includes(fullQuery)) score += 45;

    for (const token of tokens) {
      const inName = name.includes(token);
      const inTarget = target.includes(token);
      const inCollection = collection.includes(token);
      const inFolder = folderPathText.includes(token);
      const inSummary = summary.includes(token);
      const inProtocol = protocol.includes(token) || streamType.includes(token);

      if (inName || inTarget || inCollection || inFolder || inSummary || inProtocol) {
        matchedCount++;
        if (name === token) score += 45;
        else if (name.startsWith(token)) score += 32;
        else if (inName) score += 24;
        if (inTarget) score += 18;
        if (inFolder) score += 15;
        if (inCollection) score += 12;
        if (inSummary) score += 8;
        if (inProtocol) score += 5;
      }
    }

    if (matchedCount > 0) {
      scored.push({ ep, matchedCount, score });
    }
  }

  scored.sort((a, b) => {
    if (b.matchedCount !== a.matchedCount) return b.matchedCount - a.matchedCount;
    if (b.score !== a.score) return b.score - a.score;
    return a.ep.name.localeCompare(b.ep.name);
  });

  return scored.map((entry) => entry.ep);
}
