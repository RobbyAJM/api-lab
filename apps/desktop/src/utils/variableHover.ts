import type { VariableResponse } from '@api-lab/api-types';
import type { VariableSource } from './variableHighlight';
import { effectiveValue, hasLocalValue } from './variableResolution.ts';

export interface ResolvedVariableDetail {
  key: string;
  exists: boolean;
  value: string;
  isSensitive: boolean;
  /** True when `value` comes from the user's local value. */
  isLocal?: boolean;
  /** The shared value, only filled in when a local value overrides it. */
  sharedValue?: string;
  /** Raw local value (null = unset); filled in for VariableResponse sources. */
  localValue?: string | null;
  id?: string;
  environmentId?: string;
  environmentName?: string;
}

function applyVariableObject(result: ResolvedVariableDetail, v: any) {
  result.value = effectiveValue({ key: v.key ?? result.key, value: v.value ?? '', local_value: v.local_value });
  result.isSensitive = Boolean(v.is_sensitive);
  result.id = v.id;
  result.localValue = v.local_value ?? null;
  if (hasLocalValue(v)) {
    result.isLocal = true;
    result.sharedValue = v.value ?? '';
  }
}

/**
 * Resolves detailed variable metadata from a variety of sources:
 * full VariableResponse array, Record<string, string>, Map, etc.
 */
export function resolveVariableMeta(
  key: string,
  variables?: VariableSource | VariableResponse[] | null,
  activeEnv?: { id?: string; name?: string } | null
): ResolvedVariableDetail {
  const result: ResolvedVariableDetail = {
    key,
    exists: false,
    value: '',
    isSensitive: false,
    environmentId: activeEnv?.id,
    environmentName: activeEnv?.name,
  };

  if (!variables) return result;

  // Case 1: Array of VariableResponse
  if (Array.isArray(variables)) {
    const found = variables.find((v) => v.key === key);
    if (found) {
      result.exists = true;
      applyVariableObject(result, found);
      result.environmentId = found.environment_id || activeEnv?.id;
    }
    return result;
  }

  // Case 2: Map
  if (variables instanceof Map) {
    if (variables.has(key)) {
      result.exists = true;
      const v = variables.get(key);
      if (typeof v === 'object' && v !== null && 'value' in v) {
        applyVariableObject(result, v);
      } else {
        result.value = String(v ?? '');
      }
    }
    return result;
  }

  // Case 3: Set
  if (variables instanceof Set) {
    if (variables.has(key)) {
      result.exists = true;
    }
    return result;
  }

  // Case 4: Plain object Record<string, any>
  if (typeof variables === 'object' && Object.prototype.hasOwnProperty.call(variables, key)) {
    result.exists = true;
    const v = (variables as Record<string, any>)[key];
    if (typeof v === 'object' && v !== null && 'value' in v) {
      applyVariableObject(result, v);
      if (v.environment_id) result.environmentId = v.environment_id;
    } else {
      result.value = String(v ?? '');
    }
    return result;
  }

  return result;
}

/** What a hover card shows for a workflow variable (`{{token}}` from a Start node / extractor). */
export interface WorkflowVariableHoverInfo {
  key: string;
  value: string;
  /** No value yet: the producing node has not run. */
  pending: boolean;
  /** e.g. "Filled when Login runs". */
  note?: string;
  type: 'persistent' | 'temporary';
  origin: 'workflow' | 'start' | 'extracted' | 'script';
  /** Start node or producing node label. */
  sourceLabel?: string;
  /** Extractor path, e.g. `body.json.token`. */
  sourcePath?: string;
}

export type WorkflowVariableLookup = (key: string) => WorkflowVariableHoverInfo | undefined;

export type VariableHoverResolution =
  | { kind: 'workflow'; workflow: WorkflowVariableHoverInfo }
  | { kind: 'environment'; meta: ResolvedVariableDetail };

/**
 * Resolves what a `{{key}}` hover card shows: workflow variables first (they override the
 * environment during runs), then the environment / provided variables.
 */
export function resolveVariableHover(
  key: string,
  options: {
    workflow?: WorkflowVariableLookup | null;
    variables?: VariableSource | VariableResponse[] | null;
    activeEnv?: { id?: string; name?: string } | null;
  }
): VariableHoverResolution {
  const workflow = options.workflow?.(key);
  if (workflow) return { kind: 'workflow', workflow };
  return { kind: 'environment', meta: resolveVariableMeta(key, options.variables, options.activeEnv) };
}

/** Short source description for a workflow variable hover, e.g. "Extracted · Login". */
export function describeWorkflowVariableSource(info: WorkflowVariableHoverInfo): string {
  switch (info.origin) {
    case 'workflow':
      return 'Workflow variable';
    case 'start':
      return info.sourceLabel ? `Start · ${info.sourceLabel}` : 'Start variable';
    case 'extracted':
      return info.sourceLabel ? `Extracted · ${info.sourceLabel}` : 'Extracted';
    case 'script':
      return info.sourceLabel ? `Script · ${info.sourceLabel}` : 'Set by script';
  }
}

/**
 * Masks sensitive values into bullet characters.
 */
export function maskSensitiveValue(value: string, maskChar: string = '•', maxDots: number = 10): string {
  if (!value) return '';
  const count = Math.min(value.length, maxDots);
  return maskChar.repeat(Math.max(6, count));
}

export interface BoundingBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width?: number;
  height?: number;
}

/**
 * Calculates viewport-constrained fixed coordinates for variable hover card popover.
 * Flips to top if overflowing window bottom.
 */
export function calculateHoverCardPosition(
  tokenRect: BoundingBox,
  cardSize: { width: number; height: number },
  viewportSize: { width: number; height: number },
  padding: number = 8
): { x: number; y: number; placement: 'top' | 'bottom' } {
  let x = tokenRect.left;
  // Prevent overflow on right edge
  if (x + cardSize.width > viewportSize.width - padding) {
    x = Math.max(padding, viewportSize.width - cardSize.width - padding);
  }
  // Prevent overflow on left edge
  if (x < padding) {
    x = padding;
  }

  const spaceBelow = viewportSize.height - tokenRect.bottom;
  const spaceAbove = tokenRect.top;

  let y: number;
  let placement: 'top' | 'bottom' = 'bottom';

  if (spaceBelow >= cardSize.height + padding || spaceBelow >= spaceAbove) {
    y = tokenRect.bottom + 6;
    placement = 'bottom';
  } else {
    y = tokenRect.top - cardSize.height - 6;
    placement = 'top';
  }

  // Ensure within screen bounds
  if (y < padding) {
    y = padding;
  }

  return { x: Math.round(x), y: Math.round(y), placement };
}

/**
 * Standalone hit-test function: finds variable token under mouse coordinates.
 */
export function findHoveredVariableToken(
  container: { querySelectorAll: (selector: string) => any } | null,
  clientX: number,
  clientY: number
): { name: string; rect: BoundingBox } | null {
  if (!container) return null;
  const elements = container.querySelectorAll('[data-var-name]');
  for (const el of elements) {
    const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    if (!rect) continue;
    if (
      clientX >= rect.left &&
      clientX <= rect.right &&
      clientY >= rect.top &&
      clientY <= rect.bottom
    ) {
      const name = el.getAttribute ? el.getAttribute('data-var-name') : el.dataset?.varName;
      if (name) {
        return {
          name,
          rect: {
            left: rect.left,
            top: rect.top,
            right: rect.right,
            bottom: rect.bottom,
            width: rect.width,
            height: rect.height,
          },
        };
      }
    }
  }
  return null;
}

export interface HoverTimerController {
  schedule: (fn: () => void, delayMs?: number) => void;
  cancel: () => void;
  isPending: () => boolean;
}

/**
 * Creates a debounce timer controller for hover popovers.
 * Cancels existing pending timers before scheduling new ones to prevent
 * orphaned timer execution when moving cursor towards the popover.
 */
export function createHoverTimerController(): HoverTimerController {
  let timer: any = null;

  return {
    schedule: (fn: () => void, delayMs = 300) => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      timer = setTimeout(() => {
        timer = null;
        fn();
      }, delayMs);
    },
    cancel: () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
    isPending: () => timer !== null,
  };
}


/**
 * Preview of a workflow variable value that references other variables, e.g.
 * `+62812{{ITERATION}}` → `+628127`. Workflow variables resolve first, then `fallback`
 * (environment). Returns undefined when nothing would change. Cycles and unknown names stay
 * as literal placeholders.
 */
export function expandWorkflowHoverValue(
  value: string,
  lookup: WorkflowVariableLookup | null | undefined,
  fallback?: (key: string) => string | undefined,
  maxDepth = 8
): string | undefined {
  if (!value || !value.includes('{{')) return undefined;
  const resolveKey = (key: string): string | undefined => {
    const wf = lookup?.(key);
    if (wf && !wf.pending) return wf.value;
    return fallback?.(key);
  };
  const expand = (text: string, depth: number, resolving: ReadonlySet<string>): string =>
    text.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (full, raw: string) => {
      const key = raw.trim();
      if (resolving.has(key)) return full;
      const next = resolveKey(key);
      if (next === undefined) return full;
      if (!next.includes('{{') || depth >= maxDepth) return next;
      return expand(next, depth + 1, new Set([...resolving, key]));
    });
  const expanded = expand(value, 0, new Set());
  return expanded === value ? undefined : expanded;
}
