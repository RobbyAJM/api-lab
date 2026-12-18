import { appLogic, unwrapAppLogic } from './appLogic.ts';
import { fixDictionaryHandle, type FixDictionary } from './fixDictionary.ts';
import {
  getVariableTokenClassName,
  tokenizeVariables,
  type VariableSource,
} from './variableHighlight.ts';
import type { BoundingBox } from './variableHover.ts';

export type FixRawDelimiterKind =
  | 'pipe'
  | 'soh'
  | 'escaped_soh'
  | 'caret_soh'
  | 'newline';

export type FixRawTokenKind =
  | 'delimiter'
  | 'equals'
  | 'whitespace'
  | 'tag_msg_type'
  | 'tag_envelope'
  | 'tag_group_counter'
  | 'tag_sensitive'
  | 'tag_body'
  | 'tag_custom'
  | 'value_msg_type'
  | 'value_msg_type_admin'
  | 'value_envelope'
  | 'value_group_count'
  | 'value_sensitive'
  | 'value_enum'
  | 'value_number'
  | 'value_temporal'
  | 'value_text'
  | 'variable'
  | 'error';

export interface FixRawToken {
  kind: FixRawTokenKind;
  text: string;
  start: number;
  end: number;
  delimiterKind?: FixRawDelimiterKind;
  fieldTag?: number;
  fieldRawValue?: string;
  varName?: string;
  isDefined?: boolean;
  errorReason?: string;
}

export interface FixRawHoverInfo {
  tag?: number;
  name: string;
  type?: string;
  rawValue?: string;
  valueLabel?: string;
  enumDescription?: string;
  description?: string;
  isEnvelope: boolean;
  isGroupCounter: boolean;
  isSensitive: boolean;
  isUnknownTag: boolean;
  errorReason?: string;
  dictionaryVersion?: string;
}

export interface HoveredFixFieldHit {
  tag?: number;
  value?: string;
  errorReason?: string;
  rect: BoundingBox;
}

export const FIX_RAW_MIN_HEIGHT_PX = 58;
export const FIX_RAW_SINGLE_MAX_HEIGHT_PX = 168;
export const FIX_RAW_MULTILINE_MAX_HEIGHT_PX = 240;

/**
 * Tokenizes a raw FIX message string into granular syntax tokens while strictly
 * preserving every input character (`tokens.map(t => t.text).join('') === raw`)
 * so a `<pre>` backdrop stays pixel-aligned with a transparent `<textarea>`.
 */
export function tokenizeFixRaw(
  raw: string,
  dictionary?: FixDictionary | null,
  variables?: VariableSource
): FixRawToken[] {
  if (!raw) return [];
  // `{{NAME}}` never spans a FIX delimiter, so the whole text names every variable.
  const defined = variables
    ? tokenizeVariables(raw, variables)
        .filter((token) => token.isVariable && token.isDefined)
        .map((token) => token.name)
    : [];
  return unwrapAppLogic<FixRawToken[]>(
    appLogic.fixTokenize(raw, fixDictionaryHandle(dictionary), JSON.stringify(defined))
  );
}

/**
 * Returns Tailwind classes for a FIX raw syntax token without horizontal padding
 * or borders, preserving exact character-grid alignment with `<textarea>`.
 */
export function getFixRawTokenClassName(token: FixRawToken): string {
  if (token.kind === 'variable') {
    return getVariableTokenClassName(token.isDefined ?? false, true);
  }
  return appLogic.fixTokenClassName(token.kind, token.delimiterKind ?? '');
}

/**
 * Builds structured hover tooltip data for a FIX tag/value or syntax error token.
 */
export function buildFixRawHoverInfo(
  hit: Pick<HoveredFixFieldHit, 'tag' | 'value' | 'errorReason'>,
  dictionary?: FixDictionary | null
): FixRawHoverInfo {
  return unwrapAppLogic<FixRawHoverInfo>(
    appLogic.fixHoverInfo(
      fixDictionaryHandle(dictionary),
      JSON.stringify({ tag: hit.tag, value: hit.value, errorReason: hit.errorReason })
    )
  );
}

/**
 * Hit-tests rendered FIX syntax tokens in the backdrop under pointer coordinates.
 */
export function findHoveredFixFieldToken(
  container: { querySelectorAll: (selector: string) => any } | null,
  clientX: number,
  clientY: number
): HoveredFixFieldHit | null {
  if (!container) return null;
  const elements = container.querySelectorAll('[data-fix-tag], [data-fix-error]');
  for (const el of elements) {
    const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    if (!rect) continue;
    if (
      clientX >= rect.left &&
      clientX <= rect.right &&
      clientY >= rect.top &&
      clientY <= rect.bottom
    ) {
      const rawTag = el.getAttribute
        ? el.getAttribute('data-fix-tag')
        : el.dataset?.fixTag;
      const rawVal = el.getAttribute
        ? el.getAttribute('data-fix-val')
        : el.dataset?.fixVal;
      const errorReason = el.getAttribute
        ? el.getAttribute('data-fix-error')
        : el.dataset?.fixError;

      const parsedTag = rawTag !== null && rawTag !== undefined && rawTag !== ''
        ? Number(rawTag)
        : undefined;

      return {
        tag:
          parsedTag !== undefined && Number.isInteger(parsedTag) && parsedTag > 0
            ? parsedTag
            : undefined,
        value: rawVal !== null && rawVal !== undefined ? rawVal : undefined,
        errorReason: errorReason || undefined,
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
  return null;
}

/**
 * Returns true when trimmed raw FIX text contains newline-separated fields.
 */
export function isFixRawMultiline(raw: string): boolean {
  return appLogic.fixRawIsMultiline(raw);
}

/**
 * Converts any valid FIX delimiter (`|`, SOH, `\x01`, `^A`, newlines) into
 * clean `|`-delimited single-line text.
 */
export function formatFixRawAsSingleLine(raw: string): string {
  return appLogic.fixRawSingleLine(raw);
}

/**
 * Converts any valid FIX delimiter (`|`, SOH, `\x01`, `^A`, newlines) into
 * one `tag=value` pair per line.
 */
export function formatFixRawAsMultiline(raw: string): string {
  return appLogic.fixRawMultiline(raw);
}

/**
 * Clamps auto-growing Raw editor height to compact bounds.
 */
export function calculateFixRawEditorHeight(
  measuredHeight: number,
  isMultiline: boolean
): number {
  return appLogic.fixRawEditorHeight(measuredHeight, isMultiline);
}
