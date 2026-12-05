import { useEffect, useState } from 'react';
import type { Style } from '@dicebear/core';
import type { AvatarConfig } from '../utils/avatarConfig';
import {
  configCacheKey,
  getLoadedStyle,
  loadAvatarStyle,
  renderConfig,
  renderConfigNow,
} from '../utils/avatarStyleLoader';

/** The parsed DiceBear style, or `null` while its chunk loads. */
export function useAvatarStyle(id: string): Style | null {
  const [style, setStyle] = useState<Style | null>(() => getLoadedStyle(id) ?? null);

  useEffect(() => {
    let alive = true;
    const cached = getLoadedStyle(id);
    if (cached) {
      setStyle(cached);
      return;
    }
    setStyle(null);
    loadAvatarStyle(id)
      .then((s) => alive && setStyle(s))
      .catch(() => alive && setStyle(null));
    return () => {
      alive = false;
    };
  }, [id]);

  return style;
}

/** A data URI for the config, rendered locally. `null` until the style is loaded. */
export function useAvatarDataUri(config: AvatarConfig | null): string | null {
  const key = config ? configCacheKey(config) : '';
  const [uri, setUri] = useState<string | null>(() => (config ? renderConfigNow(config) : null));

  useEffect(() => {
    if (!config) {
      setUri(null);
      return;
    }
    const now = renderConfigNow(config);
    if (now) {
      setUri(now);
      return;
    }
    let alive = true;
    renderConfig(config)
      .then((u) => alive && setUri(u))
      .catch(() => alive && setUri(null));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  return uri;
}
