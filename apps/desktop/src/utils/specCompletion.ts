/**
 * Spec-aware autocompletion for request body editors (gRPC JSON, HTTP JSON, multipart).
 *
 * Pure helpers, no DOM or React: context detection at the caret (key vs value position,
 * JSON path), schema resolution against the Specification-tab data (gRPC reflection
 * fields/schemas/enums or OpenAPI requestFields/schemas/enums), suggestion building
 * and text insertion.
 */

export interface SpecFieldLike {
  name: string;
  type?: string;
  field_type?: string;
  enum?: string[];
  required?: boolean;
  description?: string;
}

export type SpecTypeStyle = 'proto' | 'openapi';

export interface SpecModel {
  fields: SpecFieldLike[];
  schemas?: Record<string, SpecFieldLike[]>;
  enums?: Record<string, string[]>;
  /** 'proto' renders `repeated X` / `message X`; 'openapi' renders `X[]` / `object X`. */
  style?: SpecTypeStyle;
}

/** `method` / `property` / `namespace` are used by the script editor (see scriptCompletions.ts). */
export type CompletionKind = 'field' | 'enum' | 'variable' | 'value' | 'method' | 'property' | 'namespace';

export interface CompletionItem {
  label: string;
  kind: CompletionKind;
  /** Right-aligned muted type badge, e.g. `int32`, `enum OrderSide`, `repeated string`. */
  detail?: string;
  /** Full signature shown above the description for the highlighted item, e.g. `get(key: string): string`. */
  signature?: string;
  description?: string;
  required?: boolean;
}

export type JsonPathSegment = string | number;

export interface JsonKeyContext {
  kind: 'key';
  /** Path of the object that owns the key being typed. */
  path: JsonPathSegment[];
  prefix: string;
  replaceStart: number;
  replaceEnd: number;
  /** Keys already present in the same object (excluding the one being typed). */
  existingKeys: string[];
}

export interface JsonValueContext {
  kind: 'value';
  /** Path to the value, ending with the owning key (and array index for repeated values). */
  path: JsonPathSegment[];
  key: string | null;
  prefix: string;
  replaceStart: number;
  replaceEnd: number;
}

export type JsonCompletionContext = JsonKeyContext | JsonValueContext;

// ---------------------------------------------------------------------------
// Type resolution
// ---------------------------------------------------------------------------

export interface ParsedSpecType {
  base: string;
  repeated: boolean;
}

export function parseSpecType(raw: string | undefined): ParsedSpecType {
  let t = (raw || '').trim();
  let repeated = false;
  if (/^repeated\s+/i.test(t)) {
    repeated = true;
    t = t.replace(/^repeated\s+/i, '');
  }
  if (t.endsWith('[]')) {
    repeated = true;
    t = t.slice(0, -2).trim();
  }
  if (t.toLowerCase() === 'array') {
    return { base: '', repeated: true };
  }
  return { base: t, repeated };
}

function fieldType(field: SpecFieldLike): string {
  return field.type ?? field.field_type ?? '';
}

function shortName(name: string): string {
  const clean = name.replace(/^\./, '');
  return clean.split('.').pop() || clean;
}

export function resolveFieldSchema(field: SpecFieldLike, model: SpecModel): SpecFieldLike[] | null {
  const { base } = parseSpecType(fieldType(field));
  const schemas = model.schemas;
  if (!schemas || !base || base === 'OneOf') return null;
  const clean = base.replace(/^\./, '');
  return schemas[base] || schemas[clean] || schemas[`.${clean}`] || schemas[shortName(base)] || null;
}

export function resolveFieldEnum(field: SpecFieldLike, model: SpecModel): string[] | null {
  if (Array.isArray(field.enum) && field.enum.length > 0) return field.enum.map(String);
  const { base } = parseSpecType(fieldType(field));
  const enums = model.enums;
  if (!enums || !base) return null;
  const hit = enums[base] || enums[shortName(base)];
  if (hit && hit.length > 0) return hit.map(String);
  if (base.toLowerCase() === 'enum' && enums[field.name]?.length) return enums[field.name].map(String);
  return null;
}

const GENERIC_ENUM_BASES = new Set(['', 'enum', 'string', 'integer', 'int32', 'number']);

/** Human-readable type label shown in the dropdown badge. */
export function formatSpecFieldType(field: SpecFieldLike, model: SpecModel): string {
  const style = model.style ?? 'proto';
  const { base, repeated } = parseSpecType(fieldType(field));
  let label: string;
  if (base === 'OneOf') {
    label = 'oneof';
  } else if (resolveFieldEnum(field, model)) {
    label = GENERIC_ENUM_BASES.has(base) ? 'enum' : `enum ${shortName(base)}`;
  } else if (resolveFieldSchema(field, model)) {
    label = `${style === 'proto' ? 'message' : 'object'} ${shortName(base)}`;
  } else {
    label = base || (repeated ? 'any' : 'string');
  }
  if (!repeated) return label;
  return style === 'proto' ? `repeated ${label}` : `${label}[]`;
}

/** Fields available inside the object at `path` (array indices are transparent). */
export function resolveFieldsAtPath(model: SpecModel, path: JsonPathSegment[]): SpecFieldLike[] | null {
  let fields: SpecFieldLike[] | null = model.fields;
  for (const seg of path) {
    if (typeof seg === 'number') continue;
    const field: SpecFieldLike | undefined = fields?.find((f) => f.name === seg);
    if (!field) return null;
    fields = resolveFieldSchema(field, model);
    if (!fields) return null;
  }
  return fields;
}

/** The field definition whose value lives at `path` (trailing array indices ignored). */
export function resolveFieldAtPath(model: SpecModel, path: JsonPathSegment[]): SpecFieldLike | null {
  let end = path.length;
  while (end > 0 && typeof path[end - 1] === 'number') end--;
  if (end === 0) return null;
  const name = path[end - 1] as string;
  const parent = resolveFieldsAtPath(model, path.slice(0, end - 1));
  return parent?.find((f) => f.name === name) ?? null;
}

// ---------------------------------------------------------------------------
// Matching & suggestion building
// ---------------------------------------------------------------------------

/** 0 = prefix match, 1 = substring match, -1 = no match. Case-insensitive. */
export function rankCompletionMatch(label: string, query: string): number {
  if (!query) return 0;
  const l = label.toLowerCase();
  const q = query.toLowerCase();
  if (l.startsWith(q)) return 0;
  if (l.includes(q)) return 1;
  return -1;
}

/** Filters and orders items (prefix matches first, then substring; stable within a group). */
export function filterCompletionItems(items: CompletionItem[], query: string, limit = 50): CompletionItem[] {
  const ranked = items
    .map((item, index) => ({ item, index, rank: rankCompletionMatch(item.label, query) }))
    .filter((r) => r.rank >= 0)
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((r) => r.item);
  // Nothing left to complete when the only match is exactly what was typed.
  if (ranked.length === 1 && ranked[0].label === query) return [];
  return ranked.slice(0, limit);
}

export function buildFieldCompletionItems(
  model: SpecModel,
  fields: SpecFieldLike[],
  existingKeys: Iterable<string> = []
): CompletionItem[] {
  const taken = new Set(existingKeys);
  return fields
    .filter((f) => f.name && !taken.has(f.name))
    .map((f) => ({
      label: f.name,
      kind: 'field' as const,
      detail: formatSpecFieldType(f, model),
      ...(f.description ? { description: f.description } : {}),
      ...(f.required ? { required: true } : {}),
    }));
}

export function buildEnumCompletionItems(model: SpecModel, field: SpecFieldLike | null): CompletionItem[] {
  if (!field) return [];
  const values = resolveFieldEnum(field, model);
  if (!values) return [];
  const { base } = parseSpecType(fieldType(field));
  const detail = GENERIC_ENUM_BASES.has(base) ? 'enum' : shortName(base);
  return values.map((v) => ({ label: v, kind: 'enum' as const, detail }));
}

/** Suggestions for the JSON editor at a detected caret context. */
export function buildJsonCompletions(model: SpecModel | null, ctx: JsonCompletionContext | null): CompletionItem[] {
  if (!model || !ctx) return [];
  if (ctx.kind === 'key') {
    const fields = resolveFieldsAtPath(model, ctx.path);
    if (!fields) return [];
    return filterCompletionItems(buildFieldCompletionItems(model, fields, ctx.existingKeys), ctx.prefix);
  }
  const field = resolveFieldAtPath(model, ctx.path);
  return filterCompletionItems(buildEnumCompletionItems(model, field), ctx.prefix);
}

/** Field-name suggestions for flat key/value editors such as multipart forms. */
export function buildFlatFieldNameCompletions(
  model: SpecModel | null,
  query: string,
  existingNames: Iterable<string>
): CompletionItem[] {
  if (!model) return [];
  const taken = new Set(existingNames);
  taken.delete(query);
  return filterCompletionItems(buildFieldCompletionItems(model, model.fields, taken), query);
}

/** Enum value suggestions for a top-level field (multipart / form value cells). */
export function buildFlatEnumCompletions(model: SpecModel | null, fieldName: string): CompletionItem[] {
  if (!model || !fieldName) return [];
  return buildEnumCompletionItems(model, resolveFieldAtPath(model, [fieldName]));
}

// ---------------------------------------------------------------------------
// JSON caret context detection (tolerant of partial / invalid JSON, comments, {{VARS}})
// ---------------------------------------------------------------------------

interface ObjectFrame {
  type: 'object';
  state: 'key' | 'colon' | 'value' | 'comma';
  key: string | null;
  keys: string[];
  segment: JsonPathSegment | null;
}

interface ArrayFrame {
  type: 'array';
  state: 'value' | 'comma';
  index: number;
  segment: JsonPathSegment | null;
}

type Frame = ObjectFrame | ArrayFrame;

const BARE_WORD = /[^\s{}[\]:,"/]/;
const TEMPLATE_VAR = /^\{\{[^{}\s]*\}\}/;
const IDENT_CHAR = /[A-Za-z0-9_$.\-]/;

function framePath(stack: Frame[]): JsonPathSegment[] {
  const path: JsonPathSegment[] = [];
  for (const f of stack) if (f.segment !== null) path.push(f.segment);
  return path;
}

function childSegment(stack: Frame[]): JsonPathSegment | null {
  const top = stack[stack.length - 1];
  if (!top) return null;
  if (top.type === 'object') return top.key ?? '';
  return top.index;
}

function markValueConsumed(stack: Frame[]) {
  const top = stack[stack.length - 1];
  if (!top) return;
  if (top.type === 'object') {
    if (top.state === 'key') {
      // Unquoted key token; treat as key.
      top.state = 'colon';
    } else {
      top.state = 'comma';
    }
  } else {
    top.state = 'comma';
  }
}

/** Skips a string starting at `i` (the opening quote). Returns end index (exclusive) and closed flag. */
function scanString(text: string, i: number): { end: number; closed: boolean } {
  let j = i + 1;
  while (j < text.length) {
    const ch = text[j];
    if (ch === '\\') {
      j += 2;
      continue;
    }
    if (ch === '"') return { end: j + 1, closed: true };
    if (ch === '\n') return { end: j, closed: false };
    j++;
  }
  return { end: text.length, closed: false };
}

/** Collects keys of the current object that appear after `from`, stopping at its closing brace. */
export function collectObjectKeysAfter(text: string, from: number): string[] {
  const keys: string[] = [];
  let depth = 0;
  let i = from;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i);
      i = nl === -1 ? text.length : nl + 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      i = close === -1 ? text.length : close + 2;
      continue;
    }
    if (ch === '"') {
      const { end, closed } = scanString(text, i);
      if (depth === 0 && closed && /^\s*:/.test(text.slice(end, end + 64))) {
        keys.push(JSON.parse(text.slice(i, end)));
      }
      i = end;
      continue;
    }
    if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') {
      if (depth === 0) break;
      depth--;
    }
    i++;
  }
  return keys;
}

function safeUnquote(raw: string): string {
  try {
    return JSON.parse(raw);
  } catch {
    return raw.slice(1, raw.endsWith('"') && raw.length > 1 ? -1 : undefined);
  }
}

/**
 * Detects whether the caret sits at a key or value position, the JSON path of the
 * surrounding container, the partially typed prefix and the range to replace.
 * Returns null inside comments, after complete values, or outside any object/array.
 */
export function analyzeJsonCompletionContext(text: string, cursor: number): JsonCompletionContext | null {
  const stack: Frame[] = [];
  let i = 0;

  const gapContext = (): JsonCompletionContext | null => {
    const top = stack[stack.length - 1];
    if (!top) return null;
    const word = { start: cursor, end: cursor };
    if (top.type === 'object' && top.state === 'key') {
      return {
        kind: 'key',
        path: framePath(stack),
        prefix: '',
        replaceStart: word.start,
        replaceEnd: word.end,
        existingKeys: [...top.keys, ...collectObjectKeysAfter(text, cursor)],
      };
    }
    if (top.type === 'object' && top.state === 'value') {
      return {
        kind: 'value',
        path: [...framePath(stack), top.key ?? ''],
        key: top.key,
        prefix: '',
        replaceStart: cursor,
        replaceEnd: cursor,
      };
    }
    if (top.type === 'array' && top.state === 'value') {
      const path = framePath(stack);
      const owner = [...path].reverse().find((s) => typeof s === 'string');
      return {
        kind: 'value',
        path: [...path, top.index],
        key: typeof owner === 'string' ? owner : null,
        prefix: '',
        replaceStart: cursor,
        replaceEnd: cursor,
      };
    }
    return null;
  };

  const tokenContext = (start: number, end: number, prefix: string): JsonCompletionContext | null => {
    const ctx = gapContext();
    if (!ctx) return null;
    ctx.prefix = prefix;
    ctx.replaceStart = start;
    ctx.replaceEnd = end;
    if (ctx.kind === 'key') {
      ctx.existingKeys = [...(stack[stack.length - 1] as ObjectFrame).keys, ...collectObjectKeysAfter(text, end)];
    }
    return ctx;
  };

  while (i < text.length) {
    if (i >= cursor) return gapContext();
    const ch = text[i];

    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    if (ch === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i);
      const end = nl === -1 ? text.length : nl;
      if (cursor > i && cursor <= end) return null;
      i = end;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      const end = close === -1 ? text.length : close + 2;
      if (cursor > i && cursor < end) return null;
      i = end;
      continue;
    }

    if (ch === '"') {
      const { end, closed } = scanString(text, i);
      const contentEnd = closed ? end - 1 : end;
      if (cursor > i && cursor <= contentEnd) {
        let replaceEnd: number;
        if (closed) {
          replaceEnd = end;
        } else {
          replaceEnd = cursor;
          while (replaceEnd < text.length && IDENT_CHAR.test(text[replaceEnd])) replaceEnd++;
        }
        return tokenContext(i, replaceEnd, text.slice(i + 1, cursor));
      }
      const top = stack[stack.length - 1];
      if (top?.type === 'object' && top.state === 'key') {
        const key = safeUnquote(text.slice(i, end));
        top.key = key;
        top.keys.push(key);
        top.state = 'colon';
      } else {
        markValueConsumed(stack);
      }
      i = end;
      continue;
    }

    if (ch === '{' && TEMPLATE_VAR.test(text.slice(i, i + 256))) {
      const m = text.slice(i, i + 256).match(TEMPLATE_VAR)!;
      const end = i + m[0].length;
      if (cursor > i && cursor < end) return null;
      markValueConsumed(stack);
      i = end;
      continue;
    }

    if (ch === '{' || ch === '[') {
      const segment = childSegment(stack);
      const parent = stack[stack.length - 1];
      if (parent) parent.state = 'comma';
      stack.push(
        ch === '{'
          ? { type: 'object', state: 'key', key: null, keys: [], segment }
          : { type: 'array', state: 'value', index: 0, segment }
      );
      i++;
      continue;
    }

    if (ch === '}' || ch === ']') {
      const want = ch === '}' ? 'object' : 'array';
      while (stack.length > 0) {
        const popped = stack.pop()!;
        if (popped.type === want) break;
      }
      i++;
      continue;
    }

    if (ch === ':') {
      const top = stack[stack.length - 1];
      if (top?.type === 'object') top.state = 'value';
      i++;
      continue;
    }

    if (ch === ',') {
      const top = stack[stack.length - 1];
      if (top?.type === 'object') {
        top.state = 'key';
        top.key = null;
      } else if (top?.type === 'array') {
        top.index++;
        top.state = 'value';
      }
      i++;
      continue;
    }

    if (BARE_WORD.test(ch)) {
      let end = i;
      while (end < text.length && BARE_WORD.test(text[end])) end++;
      if (cursor > i && cursor <= end) {
        return tokenContext(i, end, text.slice(i, cursor));
      }
      const top = stack[stack.length - 1];
      if (top?.type === 'object' && top.state === 'key') {
        const key = text.slice(i, end);
        top.key = key;
        top.keys.push(key);
        top.state = 'colon';
      } else {
        markValueConsumed(stack);
      }
      i = end;
      continue;
    }

    i++;
  }

  return i >= cursor ? gapContext() : null;
}

/**
 * Whether typing should pop the list open on its own. An empty, unquoted key slot (right after
 * `{` or `,`) stays closed so Enter keeps inserting a newline; Ctrl+Space opens it manually.
 */
export function shouldAutoOpenJsonCompletion(ctx: JsonCompletionContext | null): boolean {
  if (!ctx) return false;
  if (ctx.kind === 'key' && ctx.prefix === '' && ctx.replaceStart === ctx.replaceEnd) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Insertion
// ---------------------------------------------------------------------------

export interface CompletionEdit {
  text: string;
  cursor: number;
}

/** Applies a chosen suggestion at a JSON context. Keys become `"name": `, enum values `"VALUE"`. */
export function applyJsonCompletion(text: string, ctx: JsonCompletionContext, item: CompletionItem): CompletionEdit {
  const before = text.slice(0, ctx.replaceStart);
  let after = text.slice(ctx.replaceEnd);
  const quoted = JSON.stringify(item.label);

  if (ctx.kind === 'key') {
    const colon = after.match(/^\s*:[ \t]?/);
    if (colon) {
      after = after.slice(colon[0].length);
    }
    const inserted = `${quoted}: `;
    return { text: `${before}${inserted}${after}`, cursor: before.length + inserted.length };
  }

  return { text: `${before}${quoted}${after}`, cursor: before.length + quoted.length };
}

// ---------------------------------------------------------------------------
// Caret geometry (pure: the caller supplies measured metrics)
// ---------------------------------------------------------------------------

export function getCaretLineColumn(text: string, offset: number, tabSize = 2): { line: number; column: number } {
  const upto = text.slice(0, Math.max(0, Math.min(offset, text.length)));
  const lines = upto.split('\n');
  const last = lines[lines.length - 1];
  let column = 0;
  for (const ch of last) {
    column = ch === '\t' ? column + tabSize - (column % tabSize) : column + 1;
  }
  return { line: lines.length - 1, column };
}

export interface CaretAnchorMetrics {
  rectLeft: number;
  rectTop: number;
  paddingLeft: number;
  paddingTop: number;
  scrollLeft: number;
  scrollTop: number;
  charWidth: number;
  lineHeight: number;
  tabSize?: number;
}

/** Viewport rect of the character cell at `offset` in a monospace textarea. */
export function computeCaretAnchorRect(text: string, offset: number, m: CaretAnchorMetrics) {
  const { line, column } = getCaretLineColumn(text, offset, m.tabSize ?? 2);
  const left = m.rectLeft + m.paddingLeft + column * m.charWidth - m.scrollLeft;
  const top = m.rectTop + m.paddingTop + line * m.lineHeight - m.scrollTop;
  return { left, right: left, top, bottom: top + m.lineHeight, width: 0, height: m.lineHeight };
}

// ---------------------------------------------------------------------------
// Spec model builders
// ---------------------------------------------------------------------------

function pascal(name: string): string {
  return name
    .split(/[_\-\s]+/)
    .filter(Boolean)
    .map((p) => p[0].toUpperCase() + p.slice(1))
    .join('') || 'Message';
}

/**
 * Fallback model derived from a generated sample payload when reflection field lists are
 * unavailable. Nested objects become synthetic schemas; string values that belong to exactly
 * one known enum are typed as that enum.
 */
export function specModelFromSamplePayload(
  payload: unknown,
  enums: Record<string, string[]> = {},
  style: SpecTypeStyle = 'proto'
): SpecModel {
  const schemas: Record<string, SpecFieldLike[]> = {};
  const used = new Set<string>();

  const enumFor = (value: unknown): string | null => {
    if (typeof value !== 'string') return null;
    const hits = Object.entries(enums).filter(([, vals]) => vals.includes(value));
    return hits.length === 1 ? hits[0][0] : null;
  };

  const describe = (name: string, value: unknown, depth: number): string => {
    if (Array.isArray(value)) {
      return value.length > 0 ? `${describe(name, value[0], depth)}[]` : 'array';
    }
    if (value && typeof value === 'object') {
      let typeName = pascal(name);
      let n = 2;
      while (used.has(typeName)) typeName = `${pascal(name)}${n++}`;
      used.add(typeName);
      schemas[typeName] = depth < 8 ? fieldsOf(value as Record<string, unknown>, depth + 1) : [];
      return typeName;
    }
    const enumName = enumFor(value);
    if (enumName) return enumName;
    if (typeof value === 'number') return Number.isInteger(value) ? 'int32' : 'double';
    if (typeof value === 'boolean') return 'bool';
    return 'string';
  };

  const fieldsOf = (obj: Record<string, unknown>, depth: number): SpecFieldLike[] =>
    Object.entries(obj).map(([k, v]) => ({ name: k, type: describe(k, v, depth) }));

  const root = payload && typeof payload === 'object' && !Array.isArray(payload)
    ? fieldsOf(payload as Record<string, unknown>, 0)
    : [];
  return { fields: root, schemas, enums, style };
}

export interface GrpcSpecModelInput {
  requestFields?: Array<{ name: string; field_type: string }>;
  schemas?: Record<string, Array<{ name: string; field_type: string }>>;
  enums?: Record<string, string[]>;
  samplePayload?: unknown;
}

/** Same sources as the gRPC Specification tab: reflection fields + schemas, sample-payload fallback. */
export function buildGrpcSpecModel(input: GrpcSpecModelInput): SpecModel | null {
  const enums = input.enums || {};
  if (input.requestFields && input.requestFields.length > 0) {
    return {
      fields: input.requestFields.map((f) => ({ name: f.name, type: f.field_type })),
      schemas: Object.fromEntries(
        Object.entries(input.schemas || {}).map(([k, v]) => [k, v.map((f) => ({ name: f.name, type: f.field_type }))])
      ),
      enums,
      style: 'proto',
    };
  }
  if (input.samplePayload && typeof input.samplePayload === 'object') {
    const model = specModelFromSamplePayload(input.samplePayload, enums, 'proto');
    return model.fields.length > 0 ? model : null;
  }
  return null;
}

/** Same sources as the HTTP Specification tab (OpenAPI/Swagger requestFields, schemas, enums). */
export function buildHttpSpecModel(
  spec: { requestFields?: SpecFieldLike[]; schemas?: Record<string, SpecFieldLike[]>; enums?: Record<string, string[]> } | null | undefined
): SpecModel | null {
  if (!spec?.requestFields || spec.requestFields.length === 0) return null;
  return { fields: spec.requestFields, schemas: spec.schemas, enums: spec.enums, style: 'openapi' };
}
