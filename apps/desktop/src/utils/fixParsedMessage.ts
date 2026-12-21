import type { FixMessageField, FixSensitiveField } from '@api-lab/api-types';
import { appLogic, unwrapAppLogic } from './appLogic.ts';
import {
  fixDefinitionRef,
  type FixDictionary,
  type FixEnumValue,
  type FixFieldDefinition,
  type FixGroupMember,
} from './fixDictionary.ts';

export type FixFieldSection = 'header' | 'body' | 'trailer';

export interface FixParsedFieldNode {
  kind: 'field';
  tag: number;
  tagText: string;
  name?: string;
  value: string;
  definition?: FixFieldDefinition;
  section: FixFieldSection;
  groupName?: string;
  entryIndex?: number;
  sourceIndex: number;
  warnings: string[];
}

export interface FixParsedGroupEntry {
  index: number;
  nodes: FixParsedNode[];
  summary: string;
}

export interface FixParsedGroupNode {
  kind: 'group';
  counterTag: number;
  tagText: string;
  name: string;
  countValue: string;
  declaredCount: number | null;
  actualCount: number;
  entries: FixParsedGroupEntry[];
  definition: FixGroupMember;
  delimiterTag?: number;
  section: FixFieldSection;
  warnings: string[];
}

export type FixParsedNode = FixParsedFieldNode | FixParsedGroupNode;

export interface ParsedFixMessage {
  beginString?: string;
  msgType: string;
  messageName?: string;
  dictionaryVersion: string;
  nodes: FixParsedNode[];
  warnings: string[];
  fieldCount: number;
  groupCount: number;
}

export interface FixFieldValueDisplay {
  raw: string;
  label?: string;
  secondary?: string;
  enumDescription?: string;
  isEnum: boolean;
}

export interface FixFieldReference {
  tag: number;
  name: string;
  type?: string;
  typeDescription?: string;
  description?: string;
  dictionaryVersion: string;
  enumValues: FixEnumValue[];
  currentValue?: string;
  currentEnum?: FixEnumValue;
  isGroupCounter: boolean;
  groupContext?: string;
  messageName?: string;
}

/**
 * Converts the ordered wire fields retained by the native FIX session into a
 * display tree with dictionary names, enum labels, warnings, and repeating
 * groups. Wire order is preserved.
 */
export function parseFixMessageForDisplay(
  fields: FixMessageField[],
  dictionary: FixDictionary
): ParsedFixMessage {
  const parsed = unwrapAppLogic<ParsedFixMessage>(
    appLogic.fixParseMessage(dictionary.handle, JSON.stringify(fields))
  );
  attachDefinitions(parsed.nodes, dictionary);
  return parsed;
}

/** Field nodes cross the bridge by tag; give them the dictionary's own definitions. */
function attachDefinitions(nodes: FixParsedNode[], dictionary: FixDictionary): void {
  for (const node of nodes) {
    if (node.kind === 'field') {
      // Invalid tags of unknown messages are NaN, which JSON sends as null.
      if ((node.tag as number | null) === null) node.tag = Number(node.tagText);
      node.definition = dictionary.fieldByTag(node.tag);
    } else {
      for (const entry of node.entries) attachDefinitions(entry.nodes, dictionary);
    }
  }
}

/**
 * Returns the display label for a field value using the active dictionary.
 */
export function formatFixFieldValue(
  dictionary: FixDictionary,
  definition: FixFieldDefinition | undefined,
  raw: string
): FixFieldValueDisplay {
  return unwrapAppLogic<FixFieldValueDisplay>(
    appLogic.fixFormatFieldValue(dictionary.handle, fixDefinitionRef(dictionary, definition), raw)
  );
}

/**
 * Builds the data shown when a user clicks a field tag or field name.
 */
export function getFixFieldReference(
  dictionary: FixDictionary,
  tag: number | string,
  currentValue?: string,
  groupContext?: string,
  messageName?: string
): FixFieldReference {
  // JSON has no NaN: send it as text and restore it on the way back.
  const sent = typeof tag === 'number' && Number.isNaN(tag) ? 'NaN' : tag;
  const reference = unwrapAppLogic<FixFieldReference>(
    appLogic.fixFieldReference(
      dictionary.handle,
      JSON.stringify({ tag: sent, currentValue, groupContext, messageName })
    )
  );
  if ((reference.tag as number | null) === null) reference.tag = NaN;
  return reference;
}

/**
 * Indexes locally available sensitive field values by their wire position.
 */
export function indexFixSensitiveFields(
  fields: FixSensitiveField[] | undefined
): Map<number, FixSensitiveField> {
  const indexed = new Map<number, FixSensitiveField>();
  for (const field of fields || []) {
    if (
      Number.isSafeInteger(field.field_index) &&
      field.field_index >= 0 &&
      typeof field.value === 'string'
    ) {
      indexed.set(field.field_index, field);
    }
  }
  return indexed;
}

/**
 * Returns a sensitive value only when the entry's tag still matches the parsed
 * field at the same wire position.
 */
export function resolveSensitiveFieldValue(
  indexed: Map<number, FixSensitiveField>,
  node: Pick<FixParsedFieldNode, 'sourceIndex' | 'tagText'>
): string | undefined {
  const sensitive = indexed.get(node.sourceIndex);
  return sensitive && sensitive.tag === node.tagText
    ? sensitive.value
    : undefined;
}

/**
 * Formats a raw group entry as a compact summary such as
 * `BID · 2049991 · 10.00`.
 */
export function buildGroupEntrySummary(
  nodes: FixParsedNode[],
  groupName: string
): string {
  const fields = nodes.map((node) =>
    node.kind === 'field'
      ? { kind: 'field', tag: node.tag, value: node.value, definition: node.definition ?? null }
      : { kind: 'group' }
  );
  return unwrapAppLogic<string>(appLogic.fixGroupEntrySummary(JSON.stringify(fields), groupName));
}

/**
 * Calculates a viewport-safe anchored popover placement.
 */
export function calculateFixPopoverPosition(
  anchor: { top: number; right: number; bottom: number; left: number },
  viewport: { width: number; height: number },
  preferredWidth = 420,
  preferredMaxHeight = 480
): {
  left: number;
  width: number;
  maxHeight: number;
  placement: 'above' | 'below';
} {
  const { top, right, bottom, left } = anchor;
  return unwrapAppLogic(
    appLogic.fixPopoverPosition(
      JSON.stringify({
        anchor: { top, right, bottom, left },
        viewport: { width: viewport.width, height: viewport.height },
        preferredWidth,
        preferredMaxHeight,
      })
    )
  );
}
