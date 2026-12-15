import type { Protocol } from '@api-lab/api-types';
import { createDefaultFixEndpointConfig } from './fixSession.ts';

/** Config of a new endpoint created from the sidebar (or by MCP `create_endpoint`). */
export function defaultEndpointConfig(protocol: Protocol): Record<string, any> {
  if (protocol === 'http') {
    return {
      method: 'GET',
      url: 'https://httpbin.org/get',
      headers: {},
      query_params: [],
      body: '',
    };
  }
  if (protocol === 'fix') {
    return createDefaultFixEndpointConfig() as unknown as Record<string, any>;
  }
  return {
    server_address: 'localhost:50051',
    service: '',
    method: '',
    stream_type: 'unary',
    metadata: {},
    payload: {},
  };
}
