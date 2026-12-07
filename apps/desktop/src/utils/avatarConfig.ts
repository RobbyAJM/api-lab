/**
 * The persisted avatar: which DiceBear 11 style, and the render options
 * (seed included) that go straight into `new Avatar(style, options)`.
 *
 * Stored on the user as a compact JSON string:
 *   {"v":1,"style":"lorelei","options":{"seed":"Felix","hairColor":["b5552b"]}}
 *
 * Older rows hold the DiceBear 10.x era formats, which still parse:
 *   - `style:seed?backgroundColor=..&radius=..&hair=variant12`
 *   - `https://api.dicebear.com/10.x/<style>/svg?seed=..&hairVariant=..`
 *   - a bare seed (rendered with the default style)
 */
import { AVATAR_STYLE_IDS } from './avatarStyleCatalog.ts';

export type AvatarOptions = Record<string, unknown>;

export interface AvatarConfig {
  style: string;
  /** Render options, `seed` included. */
  options: AvatarOptions;
}

export const AVATAR_CONFIG_VERSION = 1;
export const DEFAULT_AVATAR_STYLE = 'lorelei';
export const DEFAULT_AVATAR_SEED = 'api-lab';
/** Matches the server-side cap on `users.avatar`. */
export const MAX_AVATAR_CONFIG_BYTES = 8 * 1024;

export const DEFAULT_AVATAR_CONFIG: AvatarConfig = Object.freeze({
  style: DEFAULT_AVATAR_STYLE,
  options: Object.freeze({ seed: DEFAULT_AVATAR_SEED }),
}) as AvatarConfig;

export function isKnownStyle(style: unknown): style is string {
  return typeof style === 'string' && AVATAR_STYLE_IDS.includes(style);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Drops `undefined` entries so the stored string stays minimal and stable. */
export function compactOptions(options: AvatarOptions): AvatarOptions {
  const out: AvatarOptions = {};
  for (const [key, value] of Object.entries(options)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

export function getSeed(options: AvatarOptions): string {
  return typeof options.seed === 'string' && options.seed.trim() ? options.seed : DEFAULT_AVATAR_SEED;
}

export function serializeAvatarConfig(config: AvatarConfig): string {
  const style = isKnownStyle(config.style) ? config.style : DEFAULT_AVATAR_STYLE;
  const options = compactOptions({ ...config.options, seed: getSeed(config.options) });
  return JSON.stringify({ v: AVATAR_CONFIG_VERSION, style, options });
}

function parseJsonConfig(raw: string): AvatarConfig | null {
  if (new TextEncoder().encode(raw).length > MAX_AVATAR_CONFIG_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  if (typeof parsed.v === 'number' && parsed.v > AVATAR_CONFIG_VERSION) return null;
  if (!isKnownStyle(parsed.style) || !isPlainObject(parsed.options)) return null;
  const options = compactOptions(parsed.options);
  return { style: parsed.style, options: { ...options, seed: getSeed(options) } };
}

/** Legacy 10.x query keys that were transforms, not components. */
const LEGACY_RESERVED = new Set(['seed', 'backgroundColor', 'radius', 'borderRadius', 'flip', 'rotate', 'scale']);

function legacyQueryToOptions(query: URLSearchParams): AvatarOptions {
  const options: AvatarOptions = {};

  const bg = query.get('backgroundColor');
  if (bg && bg !== 'transparent') {
    options.backgroundColor = bg
      .split(',')
      .map((c) => c.trim().replace(/^#/, '').toLowerCase())
      .filter((c) => /^[0-9a-f]{3,8}$/.test(c));
  }

  const radius = Number.parseInt(query.get('borderRadius') ?? query.get('radius') ?? '', 10);
  if (Number.isFinite(radius) && radius > 0) options.borderRadius = Math.min(50, radius);

  const flip = query.get('flip');
  if (flip === 'true' || flip === 'horizontal') options.flip = 'horizontal';
  else if (flip === 'vertical' || flip === 'both') options.flip = flip;

  const rotate = Number.parseInt(query.get('rotate') ?? '', 10);
  if (Number.isFinite(rotate) && rotate !== 0) options.rotate = rotate;

  const scale = Number.parseFloat(query.get('scale') ?? '');
  if (Number.isFinite(scale)) {
    // The old client stored percent (120), the 10.x HTTP API a factor (1.2).
    const factor = scale > 10 ? scale / 100 : scale;
    if (factor !== 1) options.scale = Math.round(factor * 100) / 100;
  }

  for (const [key, value] of query.entries()) {
    if (LEGACY_RESERVED.has(key) || !value) continue;
    if (key.endsWith('Probability')) {
      const p = Number.parseInt(value, 10);
      if (Number.isFinite(p)) options[key] = Math.max(0, Math.min(100, p));
      continue;
    }
    const component = key.endsWith('Variant') ? key.slice(0, -'Variant'.length) : key;
    const variants = value
      .split(',')
      .map((v) => v.trim())
      .filter(Boolean);
    if (component && variants.length > 0) options[`${component}Variant`] = variants;
  }

  return options;
}

function parseLegacy(raw: string): AvatarConfig {
  let base = raw;
  let query = new URLSearchParams();
  const q = raw.indexOf('?');
  if (q !== -1) {
    base = raw.slice(0, q);
    query = new URLSearchParams(raw.slice(q + 1));
  }

  const legacy = legacyQueryToOptions(query);
  const seedParam = query.get('seed')?.trim();

  const url = base.match(/api\.dicebear\.com\/[^/]+\/([^/?#]+)/i);
  if (url) {
    const style = url[1].toLowerCase();
    return {
      style: isKnownStyle(style) ? style : DEFAULT_AVATAR_STYLE,
      options: { ...legacy, seed: seedParam || DEFAULT_AVATAR_SEED },
    };
  }

  const colon = base.indexOf(':');
  if (colon !== -1) {
    const style = base.slice(0, colon).trim().toLowerCase();
    const seed = seedParam || base.slice(colon + 1).trim() || DEFAULT_AVATAR_SEED;
    if (isKnownStyle(style)) return { style, options: { ...legacy, seed } };
  }

  return { style: DEFAULT_AVATAR_STYLE, options: { ...legacy, seed: seedParam || base.trim() || DEFAULT_AVATAR_SEED } };
}

/** Reads any stored avatar value. Never throws; unknown input yields the default avatar. */
export function parseAvatarConfig(raw?: string | null): AvatarConfig {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { style: DEFAULT_AVATAR_STYLE, options: { seed: DEFAULT_AVATAR_SEED } };
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) {
    return parseJsonConfig(trimmed) ?? { style: DEFAULT_AVATAR_STYLE, options: { seed: DEFAULT_AVATAR_SEED } };
  }
  return parseLegacy(trimmed);
}
