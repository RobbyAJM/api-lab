import test from 'node:test';
import assert from 'node:assert/strict';
import type { Endpoint } from '@api-lab/api-types';
import { computeConflictDiffs, isTabConflicted } from './conflictDetector.ts';

const baseHttpEndpoint: Endpoint = {
  id: 'ep-1',
  collection_id: 'col-1',
  folder_id: null,
  name: 'Get User',
  protocol: 'http',
  version: 1,
  sort_order: 0,
  created_at: '',
  updated_at: '',
  config: {
    method: 'GET',
    url: 'https://api.example.com/users/1',
    body: '{"role":"user"}',
    pre_request_script: 'pm.environment.set("REQ_ID", "1");',
  },
};

const baseGrpcEndpoint: Endpoint = {
  id: 'ep-2',
  collection_id: 'col-1',
  folder_id: null,
  name: 'GetUser',
  protocol: 'grpc',
  version: 2,
  sort_order: 1,
  created_at: '',
  updated_at: '',
  config: {
    server_address: 'localhost:50051',
    service: 'user.UserService',
    method: 'GetUser',
    payload: { id: 1 },
  },
};

test('computeConflictDiffs: detects FIX connection and credential differences', () => {
  const localEndpoint: Endpoint = {
    ...baseGrpcEndpoint,
    id: 'ep-fix',
    name: 'Order Session',
    protocol: 'fix',
    config: { host: 'fix.example.com', port: '9876' },
  };
  const remoteEndpoint: Endpoint = {
    ...localEndpoint,
    version: 3,
    config: { host: 'fix2.example.com', port: '9876' },
  };
  const diffs = computeConflictDiffs(localEndpoint, remoteEndpoint, {
    host: 'fix.example.com',
    port: '9876',
    username: 'client',
    password: 'secret',
    transport: 'stunnel_managed',
  });
  assert.equal(diffs.some((diff) => diff.field === 'FIX Host'), true);
  assert.equal(
    diffs.some((diff) => diff.field === 'FIX Password' && diff.localVal === 'configured'),
    true
  );
  assert.equal(
    JSON.stringify(diffs).includes('secret'),
    false,
    'raw passwords must not appear in conflict diffs'
  );
});

test('computeConflictDiffs: detects HTTP method, url, body and script differences', () => {
  const remoteEndpoint: Endpoint = {
    ...baseHttpEndpoint,
    version: 2,
    config: {
      method: 'POST',
      url: 'https://api.example.com/users/2',
      body: '{"role":"admin"}',
      pre_request_script: 'pm.environment.set("REQ_ID", "2");',
    },
  };

  const localConfig = {
    method: 'GET',
    url: 'https://api.example.com/users/1',
    body: '{"role":"user"}',
    pre_request_script: 'pm.environment.set("REQ_ID", "1");',
  };

  const diffs = computeConflictDiffs(baseHttpEndpoint, remoteEndpoint, localConfig);
  assert.equal(diffs.length, 4);
  assert.equal(diffs[0].field, 'Method');
  assert.equal(diffs[0].localVal, 'GET');
  assert.equal(diffs[0].remoteVal, 'POST');

  assert.equal(diffs[1].field, 'URL');
  assert.equal(diffs[2].field, 'Body');
  assert.equal(diffs[3].field, 'Pre-request Script');
});

test('computeConflictDiffs: detects Before-response script differences', () => {
  const remoteEndpoint: Endpoint = {
    ...baseHttpEndpoint,
    version: 2,
    config: { ...baseHttpEndpoint.config, before_response_script: 'pm.response.setBody("remote");' },
  };
  const localConfig = { ...baseHttpEndpoint.config, before_response_script: 'pm.response.setBody("local");' };
  const diffs = computeConflictDiffs(baseHttpEndpoint, remoteEndpoint, localConfig);
  assert.deepEqual(diffs.map((d) => d.field), ['Before-response Script']);
});

test('computeConflictDiffs: returns empty list when configurations match', () => {
  const remoteEndpoint: Endpoint = { ...baseHttpEndpoint, version: 2 };
  const diffs = computeConflictDiffs(baseHttpEndpoint, remoteEndpoint, baseHttpEndpoint.config);
  assert.equal(diffs.length, 0);
});

test('computeConflictDiffs: detects gRPC address, service and payload differences', () => {
  const remoteEndpoint: Endpoint = {
    ...baseGrpcEndpoint,
    version: 3,
    config: {
      server_address: 'grpc.internal:9090',
      service: 'user.UserService',
      method: 'GetUser',
      payload: { id: 2 },
    },
  };

  const localConfig = {
    server_address: 'localhost:50051',
    service: 'user.UserService',
    method: 'GetUser',
    payload: { id: 1 },
  };

  const diffs = computeConflictDiffs(baseGrpcEndpoint, remoteEndpoint, localConfig);
  assert.equal(diffs.length, 2);
  assert.equal(diffs[0].field, 'Server Address');
  assert.equal(diffs[1].field, 'Payload');
});

test('computeConflictDiffs: detects headers, query params and auth changes', () => {
  const remoteEndpoint: Endpoint = {
    ...baseHttpEndpoint,
    version: 3,
    config: {
      method: 'GET',
      url: 'https://api.example.com/users/1',
      headers: { 'X-Custom-Header': 'val2' },
      query_params: [['limit', '50']],
      auth: { auth_type: 'bearer', token: 'secret' },
    },
  };

  const localConfig = {
    method: 'GET',
    url: 'https://api.example.com/users/1',
    headers: { 'X-Custom-Header': 'val1' },
    query_params: [['limit', '10']],
    auth: { auth_type: 'none' },
  };

  const diffs = computeConflictDiffs(baseHttpEndpoint, remoteEndpoint, localConfig);
  assert.equal(diffs.length, 3);
  assert.equal(diffs[0].field, 'Headers');
  assert.equal(diffs[1].field, 'Query Parameters');
  assert.equal(diffs[2].field, 'Auth Type');
  assert.equal(diffs[2].localVal, 'none');
  assert.equal(diffs[2].remoteVal, 'bearer');
});

test('computeConflictDiffs: detects gRPC metadata differences', () => {
  const remoteEndpoint: Endpoint = {
    ...baseGrpcEndpoint,
    version: 4,
    config: {
      ...baseGrpcEndpoint.config,
      metadata: { authorization: 'Bearer token-remote' },
    },
  };

  const localConfig = {
    ...baseGrpcEndpoint.config,
    metadata: { authorization: 'Bearer token-local' },
  };

  const diffs = computeConflictDiffs(baseGrpcEndpoint, remoteEndpoint, localConfig);
  assert.equal(diffs.length, 1);
  assert.equal(diffs[0].field, 'Metadata');
});

test('isTabConflicted: true when server version exceeds tab version', () => {
  const tabEp: Endpoint = { ...baseHttpEndpoint, version: 1 };
  const serverEndpoints: Endpoint[] = [{ ...baseHttpEndpoint, version: 2 }];

  assert.equal(isTabConflicted(tabEp, serverEndpoints), true);
  assert.equal(isTabConflicted(tabEp, [{ ...baseHttpEndpoint, version: 1 }]), false);
  assert.equal(isTabConflicted(tabEp, []), false);
  assert.equal(isTabConflicted(tabEp, undefined), false);
});
