/**
 * Pure helpers behind the avatar playground, ported from the DiceBear docs
 * playground (github.com/dicebear/dicebear, apps/docs, MIT): everything the
 * UI lists and edits is derived from the style's own OptionsDescriptor rather
 * than written by hand, so a new @dicebear/styles release needs no code change.
 *
 * Every function takes a loaded `Style` (or plain data) and returns new
 * values; nothing here touches React or the network.
 */
import { Avatar, OptionsDescriptor, Style } from '@dicebear/core';
import type { AvatarOptions } from './avatarConfig.ts';

export type Descriptor = ReturnType<OptionsDescriptor['toJSON']>;
export type FieldDescriptor = Descriptor[string];

export interface ComponentInfo {
  name: string;
  variants: string[];
  hasProbability: boolean;
  /** The style's own probability for this component, 0-100. */
  defaultProbability: number;
}

export interface ColorInfo {
  name: string;
  key: string;
  /** Style defaults without `#`. */
  defaultValues: string[];
  hasFill: boolean;
  hasOrder: boolean;
}

export type GeneralEntryId = 'presets' | 'canvas' | 'tags';

export type PlaygroundEntry =
  | { kind: 'general'; id: GeneralEntryId }
  | { kind: 'component'; name: string }
  | { kind: 'color'; name: string };

export interface StylePreset {
  id: string;
  name: string;
  summary: string;
  description?: string;
  options: AvatarOptions;
}

// ---------------------------------------------------------------------------
// Descriptor & entries
// ---------------------------------------------------------------------------

const descriptorCache = new WeakMap<Style, Descriptor>();

export function describeStyle(style: Style): Descriptor {
  let d = descriptorCache.get(style);
  if (!d) {
    d = new OptionsDescriptor(style).toJSON();
    descriptorCache.set(style, d);
  }
  return d;
}

/** `hairAccessories` -> `Hair Accessories`, `variant01` -> `Variant 01`. */
export function capitalCase(name: string): string {
  return name
    .replace(/([a-z])([A-Z0-9])/g, '$1 $2')
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

export function deriveComponents(style: Style, descriptor: Descriptor = describeStyle(style)): ComponentInfo[] {
  const result: ComponentInfo[] = [];
  // The descriptor leaves alias components out, so every weighted `*Variant`
  // enum is a source component.
  for (const [key, field] of Object.entries(descriptor)) {
    if (!key.endsWith('Variant') || field.type !== 'enum' || !field.weighted) continue;
    const name = key.slice(0, -'Variant'.length);
    result.push({
      name,
      variants: [...field.values],
      hasProbability: `${name}Probability` in descriptor,
      defaultProbability: style.components().get(name)?.probability() ?? 100,
    });
  }
  return result.sort((a, b) => a.name.localeCompare(b.name));
}

export function deriveColors(style: Style, descriptor: Descriptor = describeStyle(style)): ColorInfo[] {
  const defaults = new Map<string, string[]>();
  for (const [name, color] of style.colors()) {
    defaults.set(
      name,
      color.values().map((v) => v.replace(/^#/, '').toLowerCase())
    );
  }

  const result: ColorInfo[] = [];
  for (const [key, field] of Object.entries(descriptor)) {
    if (field.type !== 'color' || !key.endsWith('Color')) continue;
    const name = key.slice(0, -'Color'.length);
    result.push({
      name,
      key,
      defaultValues: defaults.get(name) ?? [],
      hasFill: `${key}Fill` in descriptor,
      hasOrder: `${key}Order` in descriptor,
    });
  }
  const background = result.filter((c) => c.name === 'background');
  const rest = result.filter((c) => c.name !== 'background').sort((a, b) => a.name.localeCompare(b.name));
  return [...background, ...rest];
}

export function styleTags(descriptor: Descriptor): string[] {
  const field = descriptor.tags;
  return field && field.type === 'enum' ? [...field.values] : [];
}

export function deriveGeneralEntries(descriptor: Descriptor, hasPresets: boolean): { id: GeneralEntryId; label: string }[] {
  const list: { id: GeneralEntryId; label: string }[] = [];
  if (hasPresets) list.push({ id: 'presets', label: 'Presets' });
  list.push({ id: 'canvas', label: 'Canvas' });
  if (styleTags(descriptor).length > 0) list.push({ id: 'tags', label: 'Tags' });
  return list;
}

export const CANVAS_KEYS = ['flip', 'rotate', 'scale', 'translateX', 'translateY', 'borderRadius'] as const;

/** The option keys an entry owns, for its reset and its changed mark. */
export function keysOf(entry: PlaygroundEntry): string[] {
  if (entry.kind === 'component') return [`${entry.name}Variant`, `${entry.name}Probability`];
  if (entry.kind === 'color') {
    const key = `${entry.name}Color`;
    return ['', 'Fill', 'Angle', 'FillStops', 'Order'].map((suffix) => `${key}${suffix}`);
  }
  switch (entry.id) {
    case 'presets':
      return [];
    case 'canvas':
      return [...CANVAS_KEYS];
    case 'tags':
      return ['tags'];
  }
}

export function isEntryChanged(entry: PlaygroundEntry, options: AvatarOptions): boolean {
  return keysOf(entry).some((key) => key in options);
}

export function resetEntry(entry: PlaygroundEntry, options: AvatarOptions): AvatarOptions {
  const next = { ...options };
  for (const key of keysOf(entry)) delete next[key];
  return next;
}

export function entryKey(entry: PlaygroundEntry): string {
  return entry.kind === 'general' ? `general:${entry.id}` : `${entry.kind}:${entry.name}`;
}

export function entryTitle(entry: PlaygroundEntry, generalLabels: Record<string, string> = {}): string {
  if (entry.kind === 'general') return generalLabels[entry.id] ?? capitalCase(entry.id);
  return capitalCase(entry.name);
}

// ---------------------------------------------------------------------------
// Option editing
// ---------------------------------------------------------------------------

/** Sets a key, or removes it when the value is `undefined`. */
export function setOption(options: AvatarOptions, key: string, value: unknown): AvatarOptions {
  const next = { ...options };
  if (value === undefined) delete next[key];
  else next[key] = value;
  return next;
}

/** The variants a component may draw from under the current options. */
export function selectedVariants(comp: ComponentInfo, options: AvatarOptions): string[] {
  const value = options[`${comp.name}Variant`];
  if (value === undefined) return [...comp.variants];
  if (typeof value === 'string') return comp.variants.includes(value) ? [value] : [];
  if (Array.isArray(value)) return comp.variants.filter((v) => value.includes(v));
  if (typeof value === 'object' && value !== null) {
    const weights = value as Record<string, number>;
    return comp.variants.filter((v) => (weights[v] ?? 0) > 0);
  }
  return [...comp.variants];
}

export function activeCount(comp: ComponentInfo, options: AvatarOptions): number {
  return selectedVariants(comp, options).length;
}

function withVariants(comp: ComponentInfo, options: AvatarOptions, list: string[]): AvatarOptions {
  const key = `${comp.name}Variant`;
  const ordered = comp.variants.filter((v) => list.includes(v));
  return setOption(options, key, ordered.length === comp.variants.length ? undefined : ordered);
}

export function toggleVariant(comp: ComponentInfo, options: AvatarOptions, variant: string): AvatarOptions {
  const current = selectedVariants(comp, options);
  const next = current.includes(variant) ? current.filter((v) => v !== variant) : [...current, variant];
  return withVariants(comp, options, next);
}

/** Only this variant, every seed. Upstream's "solo" gesture (double click). */
export function soloVariant(comp: ComponentInfo, options: AvatarOptions, variant: string): AvatarOptions {
  return withVariants(comp, options, [variant]);
}

export function selectAllVariants(comp: ComponentInfo, options: AvatarOptions): AvatarOptions {
  return setOption(options, `${comp.name}Variant`, undefined);
}

export function selectNoVariants(comp: ComponentInfo, options: AvatarOptions): AvatarOptions {
  return setOption(options, `${comp.name}Variant`, []);
}

export function probabilityOf(comp: ComponentInfo, options: AvatarOptions): number {
  const value = options[`${comp.name}Probability`];
  return typeof value === 'number' ? value : comp.defaultProbability;
}

export function isComponentHidden(comp: ComponentInfo, options: AvatarOptions): boolean {
  return options[`${comp.name}Probability`] === 0;
}

export function toggleComponentHidden(comp: ComponentInfo, options: AvatarOptions): AvatarOptions {
  const key = `${comp.name}Probability`;
  return setOption(options, key, isComponentHidden(comp, options) ? undefined : 0);
}

export function selectedColors(color: ColorInfo, options: AvatarOptions): string[] {
  const value = options[color.key];
  if (Array.isArray(value)) return value.filter((c): c is string => typeof c === 'string');
  if (typeof value === 'string') return [value];
  return color.defaultValues;
}

export function colorCount(color: ColorInfo, options: AvatarOptions): string {
  const selected = selectedColors(color, options).length;
  const total = color.defaultValues.length;
  if (total > 0) return `${selected}/${total}`;
  return selected > 0 ? String(selected) : 'none';
}

export function normalizeHex(input: string): string | null {
  const hex = input.trim().replace(/^#/, '').toLowerCase();
  if (/^[0-9a-f]{6}$/.test(hex) || /^[0-9a-f]{8}$/.test(hex)) return hex;
  if (/^[0-9a-f]{3}$/.test(hex)) return hex.split('').map((c) => c + c).join('');
  return null;
}

export function setColors(color: ColorInfo, options: AvatarOptions, values: string[]): AvatarOptions {
  const same =
    values.length === color.defaultValues.length && values.every((v, i) => v === color.defaultValues[i]);
  return setOption(options, color.key, same ? undefined : [...values]);
}

export function toggleColor(color: ColorInfo, options: AvatarOptions, hex: string): AvatarOptions {
  const current = selectedColors(color, options);
  const next = current.includes(hex) ? current.filter((c) => c !== hex) : [...current, hex];
  return setColors(color, options, next);
}

export function addColor(color: ColorInfo, options: AvatarOptions, input: string): AvatarOptions {
  const hex = normalizeHex(input);
  if (!hex) return options;
  const current = selectedColors(color, options);
  return current.includes(hex) ? options : setColors(color, options, [...current, hex]);
}

/** Swatches to offer: the style defaults, then any custom ones in use. */
export function colorPalette(color: ColorInfo, options: AvatarOptions): string[] {
  const extra = selectedColors(color, options).filter((c) => !color.defaultValues.includes(c));
  return [...color.defaultValues, ...extra];
}

// ---------------------------------------------------------------------------
// Tags (`category`, `category:value`, `!…` filter grammar)
// ---------------------------------------------------------------------------

export interface TagCategory {
  category: string;
  label: string;
  tags: { token: string; label: string }[];
}

export type TagState = 'neutral' | 'allow' | 'disallow';

export function toTagTokens(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  return Array.isArray(value) ? value.filter((t): t is string => typeof t === 'string') : [];
}

export function groupTagsByCategory(tags: string[]): TagCategory[] {
  const groups = new Map<string, { token: string; label: string }[]>();
  for (const token of tags) {
    const sep = token.indexOf(':');
    const category = sep === -1 ? token : token.slice(0, sep);
    const list = groups.get(category) ?? [];
    if (sep !== -1) list.push({ token, label: capitalCase(token.slice(sep + 1)) });
    groups.set(category, list);
  }
  return [...groups]
    .map(([category, list]) => ({
      category,
      label: capitalCase(category),
      tags: list.sort((a, b) => a.token.localeCompare(b.token)),
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

export function tagState(options: AvatarOptions, token: string): TagState {
  const tokens = toTagTokens(options.tags);
  if (tokens.includes(`!${token}`)) return 'disallow';
  return tokens.includes(token) ? 'allow' : 'neutral';
}

export const NEXT_TAG_STATE: Record<TagState, TagState> = { neutral: 'allow', allow: 'disallow', disallow: 'neutral' };

export function setTagState(options: AvatarOptions, token: string, state: TagState, bare = false): AvatarOptions {
  let next = toTagTokens(options.tags).filter((t) => t !== token && t !== `!${token}`);
  if (bare && state === 'disallow') {
    next = next.filter((t) => !t.startsWith(`${token}:`) && !t.startsWith(`!${token}:`));
  }
  if (state === 'allow') next.push(token);
  else if (state === 'disallow') next.push(`!${token}`);
  return setOption(options, 'tags', next.length > 0 ? next : undefined);
}

// ---------------------------------------------------------------------------
// Presets
// ---------------------------------------------------------------------------

export const DEFAULT_PRESET: StylePreset = {
  id: '__default',
  name: 'Default',
  summary: 'The style as it ships, with nothing set.',
  options: {},
};

/** Options without the seed, keys sorted, as a comparable string. */
export function fingerprint(options: AvatarOptions): string {
  return JSON.stringify(
    Object.keys(options)
      .filter((k) => k !== 'seed' && options[k] !== undefined)
      .sort()
      .map((k) => [k, options[k]])
  );
}

export function findActivePreset(presets: StylePreset[], options: AvatarOptions): StylePreset | undefined {
  const current = fingerprint(options);
  if (current === '[]') return DEFAULT_PRESET;
  return presets.find((p) => fingerprint(p.options) === current);
}

/** A preset replaces every option except the seed. */
export function applyPreset(preset: StylePreset, options: AvatarOptions): AvatarOptions {
  return { ...structuredClone(preset.options), seed: options.seed };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/**
 * Keeps only what the style accepts: unknown keys make the core throw, and
 * variants from 10.x-era avatars may no longer exist. A list that loses all
 * its values is dropped (seed default) rather than left empty ("none").
 */
export function sanitizeOptions(descriptor: Descriptor, options: AvatarOptions): AvatarOptions {
  const out: AvatarOptions = {};
  for (const [key, value] of Object.entries(options)) {
    if (value === undefined) continue;
    const field = descriptor[key];
    if (!field) continue;
    if (field.type === 'enum' && !field.open) {
      const allowed = new Set(field.values);
      if (Array.isArray(value)) {
        const kept = value.filter((v) => typeof v === 'string' && allowed.has(v));
        if (kept.length === 0 && value.length > 0) continue;
        out[key] = kept;
        continue;
      }
      if (typeof value === 'string') {
        if (allowed.has(value)) out[key] = value;
        continue;
      }
      if (field.weighted && typeof value === 'object' && value !== null) {
        const kept = Object.fromEntries(Object.entries(value).filter(([v]) => allowed.has(v)));
        if (Object.keys(kept).length > 0) out[key] = kept;
        continue;
      }
      continue;
    }
    out[key] = value;
  }
  return out;
}

/** Renders the avatar; on invalid options falls back to the seed alone. */
export function renderAvatarSvg(style: Style, options: AvatarOptions): string {
  const clean = sanitizeOptions(describeStyle(style), options);
  try {
    return new Avatar(style, clean).toString();
  } catch {
    return new Avatar(style, { seed: typeof options.seed === 'string' ? options.seed : '' }).toString();
  }
}

export function svgToDataUri(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

/**
 * Renders one component variant alone on its own canvas, for the variant
 * grid. Port of DiceBear's `ComponentPreview`.
 */
export class ComponentPreview {
  #style: Style;
  #synthetic = new Map<string, Style>();
  #cache = new Map<string, string>();

  constructor(style: Style) {
    this.#style = style;
  }

  toSvg(componentName: string, variant: string, options: AvatarOptions = {}): string {
    const component = this.#style.components().get(componentName);
    if (!component) return '';

    let synthetic = this.#synthetic.get(componentName);
    if (!synthetic) {
      const def = this.#style.definition();
      // Strip scale/translate/rotate so the part renders centred on its own canvas.
      const components = { ...def.components } as Record<string, any>;
      const source = component.sourceName();
      const target = components[source];
      if (target && !('extends' in target)) {
        components[source] = {
          width: target.width,
          height: target.height,
          probability: target.probability,
          variants: target.variants,
        };
      }
      synthetic = new Style({
        canvas: {
          width: component.width(),
          height: component.height(),
          elements: [{ type: 'component', name: componentName }],
        },
        attributes: def.attributes,
        components,
        colors: def.colors,
      });
      this.#synthetic.set(componentName, synthetic);
    }

    const colorKeys = Object.fromEntries(Object.entries(options).filter(([k]) => k.endsWith('Color') && k !== 'backgroundColor'));
    try {
      return new Avatar(synthetic, {
        seed: 'Felix',
        ...colorKeys,
        backgroundColor: [],
        [`${componentName}Probability`]: 100,
        [`${componentName}Variant`]: variant,
      }).toString();
    } catch {
      return '';
    }
  }

  toDataUri(componentName: string, variant: string, options: AvatarOptions = {}): string {
    const key = `${componentName}|${variant}|${fingerprint(options)}`;
    let uri = this.#cache.get(key);
    if (uri === undefined) {
      uri = svgToDataUri(this.toSvg(componentName, variant, options));
      this.#cache.set(key, uri);
    }
    return uri;
  }
}

// ---------------------------------------------------------------------------
// Seeds & stats
// ---------------------------------------------------------------------------

export const SEED_NAMES = [
  'Felix', 'Aneka', 'Milo', 'Luna', 'Jasper', 'Nova', 'Oscar', 'Ivy', 'Kai', 'Zara', 'Leo', 'Maya', 'Theo',
  'Iris', 'Ezra', 'Nia', 'Hugo', 'Ada', 'Rumi', 'Sage', 'Otto', 'Lena', 'Remy', 'Cleo', 'Arlo', 'Wren',
  'Finn', 'Esme', 'Rio', 'Juno', 'Basil', 'Mira', 'Dante', 'Yara', 'Emil', 'Noor', 'Tariq', 'Vera', 'Kenji', 'Lyra',
];

/** FNV-1a, enough to spread seeds deterministically. */
export function hashString(input: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** `count` other seeds, stable for a given seed so the row doesn't jump around. */
export function alternateSeeds(seed: string, count = 6): string[] {
  const pool = SEED_NAMES.filter((n) => n !== seed);
  const out: string[] = [];
  let i = 0;
  while (out.length < count && i < pool.length * 4) {
    const pick = pool[hashString(`${seed}#${i}`) % pool.length];
    if (!out.includes(pick)) out.push(pick);
    i++;
  }
  return out;
}

export function randomSeed(current?: string, rand: () => number = Math.random): string {
  const pool = SEED_NAMES.filter((n) => n !== current);
  return pool[Math.floor(rand() * pool.length)];
}

/**
 * Rough count of distinct avatars the options can still produce: variants per
 * component (plus "absent" where the probability allows it) times the colors
 * per color slot. Ignores tag filters and hide rules, so it is an upper bound.
 */
export function combinationCount(style: Style, options: AvatarOptions): number {
  const descriptor = describeStyle(style);
  let total = 1;
  for (const comp of deriveComponents(style, descriptor)) {
    const p = probabilityOf(comp, options);
    const n = p <= 0 ? 0 : activeCount(comp, options);
    total *= Math.max(1, n + (p < 100 && n > 0 ? 1 : 0));
  }
  for (const color of deriveColors(style, descriptor)) {
    total *= Math.max(1, selectedColors(color, options).length);
  }
  return total;
}

// ---------------------------------------------------------------------------
// Single pick (one exact variant or color per entry)
// ---------------------------------------------------------------------------

/** `single`: one value locked, `none`: hidden / transparent, `seed`: the seed decides. */
export type PickMode = 'single' | 'none' | 'seed';

export function componentMode(comp: ComponentInfo, options: AvatarOptions): PickMode {
  if (options[`${comp.name}Probability`] === 0) return 'none';
  if (`${comp.name}Variant` in options && selectedVariants(comp, options).length === 1 && probabilityOf(comp, options) >= 100) {
    return 'single';
  }
  return 'seed';
}

export function pickedVariant(comp: ComponentInfo, options: AvatarOptions): string | null {
  return componentMode(comp, options) === 'single' ? selectedVariants(comp, options)[0] : null;
}

/** Locks the component to one variant, shown on every seed. */
export function pickVariant(comp: ComponentInfo, options: AvatarOptions, variant: string): AvatarOptions {
  const next = setOption(options, `${comp.name}Variant`, [variant]);
  // 100 only needs writing when the style would otherwise leave the part out sometimes.
  return setOption(next, `${comp.name}Probability`, comp.defaultProbability >= 100 ? undefined : 100);
}

/** Leaves the component out on every seed. */
export function pickNoVariant(comp: ComponentInfo, options: AvatarOptions): AvatarOptions {
  return setOption(setOption(options, `${comp.name}Variant`, undefined), `${comp.name}Probability`, 0);
}

/** Back to the style defaults: the seed picks among all variants. */
export function letSeedPickComponent(comp: ComponentInfo, options: AvatarOptions): AvatarOptions {
  return setOption(setOption(options, `${comp.name}Variant`, undefined), `${comp.name}Probability`, undefined);
}

/** A seed-mode setup the Pick one view can't show (several variants, a partial probability). */
export function hasComponentSeedSetup(comp: ComponentInfo, options: AvatarOptions): boolean {
  return componentMode(comp, options) === 'seed' && isEntryChanged({ kind: 'component', name: comp.name }, options);
}

export function componentSummary(comp: ComponentInfo, options: AvatarOptions): string {
  const mode = componentMode(comp, options);
  if (mode === 'none') return 'None';
  if (mode === 'single') return capitalCase(selectedVariants(comp, options)[0]);
  return `${activeCount(comp, options)}/${comp.variants.length}`;
}

export function colorMode(color: ColorInfo, options: AvatarOptions): PickMode {
  const n = selectedColors(color, options).length;
  return n === 0 ? 'none' : n === 1 ? 'single' : 'seed';
}

const COLOR_FILL_SUFFIXES = ['Fill', 'Angle', 'FillStops', 'Order'];

/** Locks the slot to one solid color. */
export function pickColor(color: ColorInfo, options: AvatarOptions, input: string): AvatarOptions {
  const hex = normalizeHex(input);
  if (!hex) return options;
  let next = setColors(color, options, [hex]);
  for (const suffix of COLOR_FILL_SUFFIXES) next = setOption(next, `${color.key}${suffix}`, undefined);
  return next;
}

/** No color: transparent background, or the part left unfilled. */
export function pickNoColor(color: ColorInfo, options: AvatarOptions): AvatarOptions {
  let next = setOption(options, color.key, []);
  for (const suffix of COLOR_FILL_SUFFIXES) next = setOption(next, `${color.key}${suffix}`, undefined);
  return next;
}

export function hasColorSeedSetup(color: ColorInfo, options: AvatarOptions): boolean {
  return colorMode(color, options) === 'seed' && isEntryChanged({ kind: 'color', name: color.name }, options);
}

export interface ResolvedPicks {
  /** Component name -> drawn variant, or null when the part is absent. */
  variants: Record<string, string | null>;
  /** Color name -> first drawn color without `#`, or null. */
  colors: Record<string, string | null>;
}

/** What the seed actually drew under the current options. */
export function resolvePicks(style: Style, options: AvatarOptions): ResolvedPicks {
  const descriptor = describeStyle(style);
  let resolved: Record<string, unknown> = {};
  try {
    resolved = new Avatar(style, sanitizeOptions(descriptor, options)).toJSON().options as Record<string, unknown>;
  } catch {
    // invalid options: nothing resolved
  }
  const variants: Record<string, string | null> = {};
  for (const comp of deriveComponents(style, descriptor)) {
    const v = resolved[`${comp.name}Variant`];
    variants[comp.name] = typeof v === 'string' ? v : Array.isArray(v) && typeof v[0] === 'string' ? v[0] : null;
  }
  const colors: Record<string, string | null> = {};
  for (const color of deriveColors(style, descriptor)) {
    const c = resolved[color.key];
    const first = typeof c === 'string' ? c : Array.isArray(c) && typeof c[0] === 'string' ? c[0] : null;
    colors[color.name] = first ? first.replace(/^#/, '').toLowerCase() : null;
  }
  return { variants, colors };
}

// ---------------------------------------------------------------------------
// Keyboard navigation
// ---------------------------------------------------------------------------

/**
 * Next index in a grid of `count` tiles laid out `columns` wide, for an arrow
 * / Home / End key. Stops at the edges. `null` when the key isn't handled.
 */
export function gridMove(index: number, key: string, count: number, columns: number): number | null {
  if (count <= 0) return null;
  const last = count - 1;
  const from = Math.min(Math.max(index, 0), last);
  let next: number;
  switch (key) {
    case 'ArrowLeft':
      next = from - 1;
      break;
    case 'ArrowRight':
      next = from + 1;
      break;
    case 'ArrowUp':
      next = from - columns;
      break;
    case 'ArrowDown':
      next = from + columns;
      break;
    case 'Home':
      return 0;
    case 'End':
      return last;
    default:
      return null;
  }
  return next < 0 || next > last ? from : next;
}

/** Up/Down/Home/End in a single-column list. */
export function listMove(index: number, key: string, count: number): number | null {
  if (key === 'ArrowLeft' || key === 'ArrowRight') return null;
  return gridMove(index, key, count, 1);
}
