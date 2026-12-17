import type { ExecutedRequestMeta } from './responseViewerUtils.ts';

/** Records which request a new response answers (the request is set when the send starts). */
export function pairResponse(
  paired: Record<string, ExecutedRequestMeta>,
  executed: Record<string, ExecutedRequestMeta>,
  endpointId: string,
  response: unknown,
  /**
   * The request this response answers, when the send captured it (overlapping sends). `null`:
   * the send failed before any request went out, so the response is paired with none (never
   * with another send's). Omitted: the endpoint's last executed request.
   */
  sentRequest?: ExecutedRequestMeta | null
): Record<string, ExecutedRequestMeta> {
  if (!endpointId || !response) return paired;
  if (sentRequest === null) {
    if (!(endpointId in paired)) return paired;
    const { [endpointId]: _dropped, ...rest } = paired;
    return rest;
  }
  const request = sentRequest ?? executed[endpointId];
  if (!request) return paired;
  return { ...paired, [endpointId]: request };
}
