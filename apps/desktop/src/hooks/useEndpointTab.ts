import { useCallback, useState } from 'react';
import {
  loadEndpointTabMemory,
  rememberEndpointTab,
  resolveRememberedTab,
  type EndpointTabSlot,
} from '../utils/endpointTabMemory';

/**
 * `useState` for an editor tab strip that survives the editor being remounted
 * (endpoint, workflow or workspace switch, app restart). Must be used in a
 * component keyed by endpoint id: the remembered tab is read on mount only.
 */
export function useEndpointTab<T extends string>(
  endpointId: string,
  slot: EndpointTabSlot,
  allowed: readonly T[],
  fallback: T
): [T, (tab: T) => void] {
  const [tab, setTab] = useState<T>(() =>
    resolveRememberedTab(loadEndpointTabMemory()[endpointId]?.[slot], allowed, fallback)
  );
  const selectTab = useCallback(
    (next: T) => {
      setTab(next);
      rememberEndpointTab(endpointId, slot, next);
    },
    [endpointId, slot]
  );
  return [tab, selectTab];
}
