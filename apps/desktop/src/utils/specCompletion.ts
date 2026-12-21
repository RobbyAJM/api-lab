/**
 * Spec-aware autocompletion for request body editors (gRPC JSON, HTTP JSON, multipart).
 *
 * The logic lives in Rust (packages/app-logic/src/editor/spec.rs): caret context detection
 * in partial JSON, schema resolution against the Specification-tab data (gRPC reflection
 * fields/schemas/enums or OpenAPI requestFields/schemas/enums), suggestion building and text
 * insertion. These wrappers keep the types, the auto-open rule and the caret rect.
 */
import { appLogic, unwrapAppLogic } from './appLogic.ts';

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

/**
 * Rust keeps each model parsed under a handle, so keystrokes do not resend it. Handles are
 * per model object (models are memoized by the editors) and released once it is collected.
 */
const modelHandles = new WeakMap<SpecModel, number>();
interface Finalizer<T> {
  register(target: object, held: T): void;
}
/** `FinalizationRegistry` (ES2021; the project's lib is ES2020). */
const Registry = (globalThis as { FinalizationRegistry?: new <T>(cleanup: (held: T) => void) => Finalizer<T> })
  .FinalizationRegistry;
const releaseModel = Registry ? new Registry<number>((handle) => appLogic.specReleaseModel(handle)) : null;

function modelHandle(model: SpecModel): number {
  let handle = modelHandles.get(model);
  if (handle === undefined) {
    handle = unwrapAppLogic<number>(appLogic.specRegisterModel(JSON.stringify(model)));
    modelHandles.set(model, handle);
    releaseModel?.register(model, handle);
  }
  return handle;
}

/**
 * Filters and orders items: prefix matches first, then substring matches, input order within
 * each, at most `limit`. Empty when the only match is exactly `query`. Returns the caller's items.
 */
export function filterCompletionItems<T extends { label: string }>(items: T[], query: string, limit = 50): T[] {
  const labels = JSON.stringify(items.map((item) => item.label));
  return unwrapAppLogic<number[]>(appLogic.specFilterLabels(labels, query, limit)).map((i) => items[i]);
}

/** Suggestions for the JSON editor at a detected caret context. */
export function buildJsonCompletions(model: SpecModel | null, ctx: JsonCompletionContext | null): CompletionItem[] {
  if (!model || !ctx) return [];
  return unwrapAppLogic<CompletionItem[]>(appLogic.specJsonCompletions(modelHandle(model), JSON.stringify(ctx)));
}

/** Field-name suggestions for flat key/value editors such as multipart forms. */
export function buildFlatFieldNameCompletions(
  model: SpecModel | null,
  query: string,
  existingNames: Iterable<string>
): CompletionItem[] {
  if (!model) return [];
  const existing = JSON.stringify(Array.from(existingNames));
  return unwrapAppLogic<CompletionItem[]>(appLogic.specFlatFieldNames(modelHandle(model), query, existing));
}

/** Enum value suggestions for a top-level field (multipart / form value cells). */
export function buildFlatEnumCompletions(model: SpecModel | null, fieldName: string): CompletionItem[] {
  if (!model || !fieldName) return [];
  return unwrapAppLogic<CompletionItem[]>(appLogic.specFlatEnumValues(modelHandle(model), fieldName));
}

/**
 * Detects whether the caret sits at a key or value position, the JSON path of the
 * surrounding container, the partially typed prefix and the range to replace.
 * Returns null inside comments, after complete values, or outside any object/array.
 */
export function analyzeJsonCompletionContext(text: string, cursor: number): JsonCompletionContext | null {
  return unwrapAppLogic<JsonCompletionContext | null>(appLogic.specJsonContext(text, cursor));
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

export interface CompletionEdit {
  text: string;
  cursor: number;
}

/** Applies a chosen suggestion at a JSON context. Keys become `"name": `, enum values `"VALUE"`. */
export function applyJsonCompletion(text: string, ctx: JsonCompletionContext, item: CompletionItem): CompletionEdit {
  return unwrapAppLogic<CompletionEdit>(appLogic.specApplyJsonCompletion(text, JSON.stringify(ctx), item.label));
}

// ---------------------------------------------------------------------------
// Caret geometry (pure: the caller supplies measured metrics)
// ---------------------------------------------------------------------------

/** Zero-based line and column of `offset`; tabs advance to the next tab stop. */
export function getCaretLineColumn(text: string, offset: number, tabSize = 2): { line: number; column: number } {
  const [line, column] = JSON.parse(
    appLogic.specCaretLineColumn(text, Math.max(0, Math.min(offset, text.length)), tabSize)
  ) as [number, number];
  return { line, column };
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
  const model = unwrapAppLogic<SpecModel>(
    appLogic.specModelFromSample(JSON.stringify({ payload: payload ?? null, enums, style }))
  );
  return { fields: model.fields, schemas: model.schemas, enums, style: model.style };
}

export interface GrpcSpecModelInput {
  requestFields?: Array<{ name: string; field_type: string }>;
  schemas?: Record<string, Array<{ name: string; field_type: string }>>;
  enums?: Record<string, string[]>;
  samplePayload?: unknown;
}

/** Same sources as the gRPC Specification tab: reflection fields + schemas, sample-payload fallback. */
export function buildGrpcSpecModel(input: GrpcSpecModelInput): SpecModel | null {
  const model = unwrapAppLogic<SpecModel | null>(appLogic.specGrpcModel(JSON.stringify(input)));
  if (!model) return null;
  return { fields: model.fields, schemas: model.schemas, enums: input.enums || {}, style: model.style };
}

/** Same sources as the HTTP Specification tab (OpenAPI/Swagger requestFields, schemas, enums). */
export function buildHttpSpecModel(
  spec: { requestFields?: SpecFieldLike[]; schemas?: Record<string, SpecFieldLike[]>; enums?: Record<string, string[]> } | null | undefined
): SpecModel | null {
  if (!spec?.requestFields || spec.requestFields.length === 0) return null;
  return { fields: spec.requestFields, schemas: spec.schemas, enums: spec.enums, style: 'openapi' };
}
