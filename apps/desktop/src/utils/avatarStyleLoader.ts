/**
 * Browser-side loading of DiceBear style definitions and presets. Each style
 * is its own lazy chunk (see AVATAR_STYLE_LOADERS); parsed `Style` instances
 * and rendered avatars are cached for the session.
 */
import { Style } from '@dicebear/core';
import { AVATAR_STYLE_LOADERS } from './avatarStyleCatalog';
import { DEFAULT_AVATAR_STYLE, parseAvatarConfig, type AvatarConfig } from './avatarConfig';
import { renderAvatarSvg, svgToDataUri, type StylePreset } from './avatarEngine';

const styleCache = new Map<string, Style>();
const pending = new Map<string, Promise<Style>>();

export function getLoadedStyle(id: string): Style | undefined {
  return styleCache.get(id);
}

export function loadAvatarStyle(id: string): Promise<Style> {
  const cached = styleCache.get(id);
  if (cached) return Promise.resolve(cached);
  let p = pending.get(id);
  if (!p) {
    const loader = AVATAR_STYLE_LOADERS[id] ?? AVATAR_STYLE_LOADERS[DEFAULT_AVATAR_STYLE];
    p = loader()
      .then((mod) => {
        const style = new Style(mod.default);
        styleCache.set(id, style);
        return style;
      })
      .finally(() => pending.delete(id));
    pending.set(id, p);
  }
  return p;
}

const presetLoaders = import.meta.glob<{ presets: StylePreset[] }>('../assets/avatar-presets/*.json', {
  import: 'default',
});
const presetCache = new Map<string, StylePreset[]>();

export async function loadStylePresets(id: string): Promise<StylePreset[]> {
  const cached = presetCache.get(id);
  if (cached) return cached;
  const load = presetLoaders[`../assets/avatar-presets/${id}.json`];
  const presets = load ? (await load()).presets : [];
  presetCache.set(id, presets);
  return presets;
}

/** Small LRU of rendered avatars keyed by the stored avatar string. */
const RENDER_CACHE_LIMIT = 300;
const renderCache = new Map<string, string>();

function remember(key: string, uri: string): string {
  renderCache.delete(key);
  renderCache.set(key, uri);
  if (renderCache.size > RENDER_CACHE_LIMIT) {
    renderCache.delete(renderCache.keys().next().value as string);
  }
  return uri;
}

export function configCacheKey(config: AvatarConfig): string {
  return `${config.style}|${JSON.stringify(config.options)}`;
}

/** Synchronous render when the style is already loaded, otherwise `null`. */
export function renderConfigNow(config: AvatarConfig): string | null {
  const key = configCacheKey(config);
  const hit = renderCache.get(key);
  if (hit) return hit;
  const style = styleCache.get(config.style);
  if (!style) return null;
  return remember(key, svgToDataUri(renderAvatarSvg(style, config.options)));
}

export async function renderConfig(config: AvatarConfig): Promise<string> {
  await loadAvatarStyle(config.style);
  return renderConfigNow(config) as string;
}

export function renderStoredAvatarNow(raw: string | null | undefined): string | null {
  return renderConfigNow(parseAvatarConfig(raw));
}
