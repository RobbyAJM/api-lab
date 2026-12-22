/**
 * `{{variable}}` templates. The rules live in the Rust `template` crate, shared with the
 * native sender: names are `[A-Za-z0-9_.-]+` with optional spaces around them, values may
 * contain templates themselves, and `{{$guid}}`-style built-ins generate a value.
 */
import { appLogic, unwrapAppLogic } from './appLogic.ts';

export type TemplateVariables = Record<string, string>;

/**
 * The scanner's rule as a regular expression source (group 1 is the name), only for
 * highlighters that combine it with other patterns. `template.test.ts` keeps it equal to Rust.
 */
export const TEMPLATE_PATTERN = String.raw`\{\{\s*(\$?[\w.-]+)\s*\}\}`;

/** What is typed after `{{` before the caret: group 1 is the name so far. */
export const OPEN_TEMPLATE_RE = /\{\{\s*(\$?[\w.-]*)$/;

export interface TemplateToken {
  /** Offsets of the whole `{{name}}` in the text. */
  start: number;
  end: number;
  name: string;
}

const mayHaveTemplate = (text: string): boolean => text.includes('{{');

/** Every `{{name}}` in `text`. */
export function templateTokens(text: string): TemplateToken[] {
  return mayHaveTemplate(text) ? unwrapAppLogic<TemplateToken[]>(appLogic.variablesTokens(text)) : [];
}

/** Resolves `{{name}}`, nested values included. Unknown names and built-ins stay as written. */
export function substituteTemplate(text: string, variables?: TemplateVariables | null): string {
  if (!text || !variables || !mayHaveTemplate(text)) return text;
  return unwrapAppLogic<string>(appLogic.variablesSubstitute(text, JSON.stringify(variables)));
}

/** {@link substituteTemplate} through the strings of arrays and objects (not their keys). */
export function substituteDeep<T>(value: T, variables: TemplateVariables): T {
  if (!value || !variables) return value;
  if (typeof value === 'string') return substituteTemplate(value, variables) as T;
  if (Array.isArray(value)) return value.map((item) => substituteDeep(item, variables)) as T;
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = substituteDeep(v, variables);
    return out as T;
  }
  return value;
}

/** Random bytes for up to 4096 built-ins, the most one `getRandomValues` call returns. */
const randomPool = (): Uint8Array => crypto.getRandomValues(new Uint8Array(65_536));

const BUILTIN_RE = /\{\{\s*\$/;
const mayHaveBuiltin = (text: string, variables: TemplateVariables): boolean =>
  mayHaveTemplate(text) && (BUILTIN_RE.test(text) || Object.values(variables).some((v) => BUILTIN_RE.test(String(v))));

/** `pm.variables.replaceIn`: {@link substituteTemplate} with new values for the built-ins. */
export function replaceInTemplate(text: string, variables: TemplateVariables): string {
  if (!mayHaveBuiltin(text, variables)) return substituteTemplate(text, variables);
  return unwrapAppLogic<string>(
    appLogic.variablesReplaceIn(text, JSON.stringify(variables), Date.now(), randomPool())
  );
}

/**
 * Gives every built-in in `value` (a request, settings, a message) its value and leaves the
 * other templates alone. Run once per send, after the pre-request scripts and before the
 * request is shown, so the request shown is the one sent.
 */
export function freezeBuiltins<T>(value: T, variables: TemplateVariables): T {
  if (value === undefined || value === null) return value;
  const json = JSON.stringify(value);
  if (!mayHaveBuiltin(json, variables)) return value;
  return unwrapAppLogic<T>(
    appLogic.variablesFreezeBuiltins(json, JSON.stringify(variables), Date.now(), randomPool())
  );
}

/** The value of a variable as scripts read it: templates inside it are resolved. */
export function readVariable(name: string, variables: TemplateVariables): string | undefined {
  const raw = variables[name];
  if (typeof raw !== 'string' || !mayHaveTemplate(raw)) return raw;
  return unwrapAppLogic<string | null>(appLogic.variablesRead(name, JSON.stringify(variables))) ?? undefined;
}

/** Names `text` depends on, directly or through the values of other variables. */
export function referencedNames(text: string, variables: TemplateVariables): string[] {
  if (!mayHaveTemplate(text)) return [];
  return unwrapAppLogic<string[]>(appLogic.variablesReferencedNames(text, JSON.stringify(variables)));
}

let builtins: ReadonlyMap<string, string> | null = null;

/** Built-in names (with `$`) and what each one produces. */
export function builtinVariables(): ReadonlyMap<string, string> {
  builtins ??= new Map(unwrapAppLogic<[string, string][]>(appLogic.variablesBuiltins()));
  return builtins;
}
