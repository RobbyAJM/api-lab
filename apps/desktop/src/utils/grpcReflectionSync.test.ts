import test from 'node:test';
import assert from 'node:assert/strict';
import { planReflectionSync, executeReflectionSync } from './grpcReflectionSync.ts';
import type { CollectionFolder, Endpoint, GrpcServiceSummary } from '@api-lab/api-types';

test('executeReflectionSync: makes appropriate delete, post, and patch calls', async () => {
  const calls: { method: string; path: string; body?: any }[] = [];
  const mockApi = {
    post: async (path: string, body: any) => {
      calls.push({ method: 'POST', path, body });
      return { id: 'new-id-' + Math.random().toString(36).slice(2, 6) };
    },
    patch: async (path: string, body: any) => {
      calls.push({ method: 'PATCH', path, body });
      return { id: 'patched' };
    },
    delete: async (path: string) => {
      calls.push({ method: 'DELETE', path });
      return { ok: true };
    },
  };

  const plan = {
    servicesToDelete: [{ folderId: 'f-old', serviceName: 'OldService' }],
    servicesToCreate: [
      {
        name: 'NewService',
        methods: [
          { name: 'NewMethod', input_type: 'Req', output_type: 'Res', stream_type: 'unary' },
        ],
      },
    ],
    methodsToCreate: [
      { folderId: 'f-existing', serviceName: 'Existing', methodName: 'AddedMethod', streamType: 'unary' },
    ],
    methodsToDelete: [{ endpointId: 'ep-delete', methodName: 'OldMethod' }],
    methodsToUpdate: [
      {
        endpoint: {
          id: 'ep-update',
          collection_id: 'col-1',
          folder_id: 'f-existing',
          name: 'UpdatedMethod',
          protocol: 'grpc' as const,
          config: { payload: { a: 1 } },
          sort_order: 0,
          version: 1,
          created_at: '',
          updated_at: '',
        },
        newPayload: { a: 1, b: 2 },
        newStreamType: 'unary',
      },
    ],
  };

  const res = await (await import('./grpcReflectionSync.ts')).executeReflectionSync(
    'col-1',
    'root-folder',
    'localhost:9091',
    plan,
    {
      'NewService/NewMethod': { foo: 'bar' },
      'Existing/AddedMethod': { val: 42 },
    },
    mockApi
  );

  assert.equal(res.servicesDeleted, 1);
  assert.equal(res.servicesCreated, 1);
  assert.equal(res.methodsDeleted, 1);
  assert.equal(res.methodsCreated, 2);
  assert.equal(res.methodsUpdated, 1);

  assert.ok(calls.some((c) => c.method === 'DELETE' && c.path === '/folders/f-old'));
  assert.ok(calls.some((c) => c.method === 'DELETE' && c.path === '/endpoints/ep-delete'));
  assert.ok(calls.some((c) => c.method === 'PATCH' && c.path === '/endpoints/ep-update'));
});

test('executeReflectionSync: reuses shared parent folder and prunes empty intermediate folders', async () => {
  const calls: { method: string; path: string; body?: any }[] = [];
  let folderIdCounter = 100;
  let endpointIdCounter = 100;

  const mockApi = {
    post: async (path: string, body: any) => {
      calls.push({ method: 'POST', path, body });
      if (path.includes('/folders')) {
        return { id: `folder-${folderIdCounter++}`, name: body.name };
      }
      return { id: `endpoint-${endpointIdCounter++}`, name: body.name };
    },
    patch: async (path: string, body: any) => {
      calls.push({ method: 'PATCH', path, body });
      return { id: 'patched' };
    },
    delete: async (path: string) => {
      calls.push({ method: 'DELETE', path });
      return { ok: true };
    },
  };

  const rootId = 'root-nutrade';
  const existingFolders: CollectionFolder[] = [
    { id: rootId, collection_id: 'c', parent_folder_id: null, name: 'NuTrade', sort_order: 0, created_at: '', updated_at: '' },
    { id: 'f-nutrade', collection_id: 'c', parent_folder_id: rootId, name: 'nutrade', sort_order: 0, created_at: '', updated_at: '' },
    { id: 'f-client', collection_id: 'c', parent_folder_id: 'f-nutrade', name: 'Client', sort_order: 0, created_at: '', updated_at: '' },
    { id: 'f-account', collection_id: 'c', parent_folder_id: 'f-client', name: 'ClientAccountAPI', sort_order: 0, created_at: '', updated_at: '' },
  ];

  // Plan:
  // 1. Add new service under existing nutrade.Client: "nutrade.Client.ClientBillingAPI"
  // It should NOT create duplicate 'nutrade' or 'Client', but reuse them!
  const plan = {
    servicesToDelete: [],
    servicesToCreate: [
      {
        name: 'nutrade.Client.ClientBillingAPI',
        methods: [
          { name: 'Pay', input_type: 'PayReq', output_type: 'PayRes', stream_type: 'unary' },
        ],
      },
    ],
    methodsToCreate: [],
    methodsToDelete: [],
    methodsToUpdate: [],
  };

  const res = await executeReflectionSync(
    'c',
    rootId,
    'localhost:9091',
    plan,
    { 'nutrade.Client.ClientBillingAPI/Pay': { amount: 100 } },
    mockApi,
    existingFolders
  );

  assert.equal(res.servicesCreated, 1);
  assert.equal(res.methodsCreated, 1);

  // Check POST calls: only ONE folder created ('ClientBillingAPI' under 'f-client')!
  const folderPosts = calls.filter((c) => c.method === 'POST' && c.path.includes('/folders'));
  assert.equal(folderPosts.length, 1);
  assert.equal(folderPosts[0].body.name, 'ClientBillingAPI');
  assert.equal(folderPosts[0].body.parent_folder_id, 'f-client');

  // Check endpoint created inside the newly created folder
  const endpointPosts = calls.filter((c) => c.method === 'POST' && c.path.includes('/endpoints'));
  assert.equal(endpointPosts.length, 1);
  const createdEp = endpointPosts[0].body.endpoints
    ? endpointPosts[0].body.endpoints[0]
    : endpointPosts[0].body;
  assert.equal(createdEp.name, 'Pay');
  assert.equal(createdEp.folder_id, 'folder-100');
  assert.deepEqual(createdEp.config.auth, { auth_type: 'inherit' });
});

test('executeReflectionSync: preserves folder settings and newly created endpoints inherit folder auth', async () => {
  const rootId = 'root-reflect';
  const existingFolders: CollectionFolder[] = [
    {
      id: rootId,
      collection_id: 'col-1',
      parent_folder_id: null,
      name: 'Services',
      grpc_url: 'localhost:50051',
      settings: {
        auth: { auth_type: 'bearer', token: 'reflection-secret-jwt' },
      },
      sort_order: 0,
      created_at: '',
      updated_at: '',
    },
    {
      id: 'f-sub',
      collection_id: 'col-1',
      parent_folder_id: rootId,
      name: 'AuthService',
      settings: {
        auth: { auth_type: 'custom', header_name: 'X-API-KEY', header_value: 'sub-folder-key' },
      },
      sort_order: 0,
      created_at: '',
      updated_at: '',
    },
  ];

  const plan = {
    servicesToDelete: [],
    servicesToCreate: [],
    methodsToCreate: [
      {
        folderId: 'f-sub',
        serviceName: 'AuthService',
        methodName: 'Login',
        streamType: 'unary',
      },
    ],
    methodsToDelete: [],
    methodsToUpdate: [],
  };

  const calls: any[] = [];
  const mockApi = {
    post: async (path: string, body: any) => {
      calls.push({ method: 'POST', path, body });
      return { id: 'ep-new' };
    },
    patch: async (path: string, body: any) => {
      calls.push({ method: 'PATCH', path, body });
      return {};
    },
    delete: async (path: string) => {
      calls.push({ method: 'DELETE', path });
      return {};
    },
  };

  await executeReflectionSync(
    'col-1',
    rootId,
    'localhost:50051',
    plan,
    { 'AuthService/Login': { username: 'test' } },
    mockApi,
    existingFolders
  );

  const endpointPosts = calls.filter((c) => c.method === 'POST' && c.path.includes('/endpoints'));
  assert.equal(endpointPosts.length, 1);
  const createdEp = endpointPosts[0].body.endpoints
    ? endpointPosts[0].body.endpoints[0]
    : endpointPosts[0].body;
  assert.equal(createdEp.name, 'Login');
  assert.equal(createdEp.folder_id, 'f-sub');
  assert.deepEqual(createdEp.config.auth, { auth_type: 'inherit' });

  // Verify that the new endpoint inherits from f-sub
  const { resolveInheritedAuth, getInheritedAuthHeader } = await import('./folderSettings.ts');
  const resolved = resolveInheritedAuth(
    { id: 'col-1', name: 'Collection', settings: { auth: { auth_type: 'none' } } },
    existingFolders,
    createdEp.folder_id
  );
  assert.ok(resolved);
  assert.equal(resolved.sourceId, 'f-sub');
  assert.equal(resolved.auth.auth_type, 'custom');
  assert.equal(resolved.auth.header_name, 'X-API-KEY');

  const header = getInheritedAuthHeader(resolved, 'grpc');
  assert.equal(header?.key, 'X-API-KEY'); // exact case
  assert.equal(header?.value, 'sub-folder-key');
});

test('planReflectionSync & executeReflectionSync: detects stale dev server_address and updates to local variable', async () => {
  const rootId = 'root-grpc';
  const existingFolders: CollectionFolder[] = [
    {
      id: rootId,
      collection_id: 'col-1',
      parent_folder_id: null,
      name: 'Services',
      grpc_url: 'dev.grpc.internal:50051',
      sort_order: 0,
      created_at: '',
      updated_at: '',
    },
    {
      id: 'f-order',
      collection_id: 'col-1',
      parent_folder_id: rootId,
      name: 'OrderService',
      sort_order: 0,
      created_at: '',
      updated_at: '',
    },
  ];

  // Endpoints currently holding stale dev URL in config
  const existingEndpoints: Endpoint[] = [
    {
      id: 'ep-get-order',
      collection_id: 'col-1',
      folder_id: 'f-order',
      name: 'GetOrder',
      protocol: 'grpc',
      config: {
        server_address: 'dev.grpc.internal:50051',
        service: 'OrderService',
        method: 'GetOrder',
        stream_type: 'unary',
        payload: { order_id: '123' },
      },
      sort_order: 0,
      version: 1,
      created_at: '',
      updated_at: '',
    },
  ];

  const freshServices: GrpcServiceSummary[] = [
    {
      name: 'OrderService',
      methods: [
        { name: 'GetOrder', input_type: 'GetOrderRequest', output_type: 'GetOrderResponse', stream_type: 'unary' },
      ],
    },
  ];

  // 1. Plan sync with target local variable URL: {{LOCAL_GRPC_URL}}
  const targetAddress = '{{LOCAL_GRPC_URL}}';
  const plan = planReflectionSync(
    rootId,
    existingFolders,
    existingEndpoints,
    freshServices,
    { 'OrderService/GetOrder': { order_id: '123' } },
    targetAddress
  );

  // Even though payload and stream_type didn't change, server address mismatch must trigger update!
  assert.equal(plan.methodsToUpdate.length, 1);
  assert.equal(plan.methodsToUpdate[0].endpoint.id, 'ep-get-order');
  assert.equal(plan.methodsToUpdate[0].newServerAddress, '{{LOCAL_GRPC_URL}}');

  // 2. Execute sync and verify patch updates config.server_address
  const patchCalls: any[] = [];
  const mockApi = {
    post: async () => ({ id: 'mock' }),
    patch: async (path: string, body: any) => {
      patchCalls.push({ path, body });
      return body;
    },
    delete: async () => ({}),
  };

  const result = await executeReflectionSync(
    'col-1',
    rootId,
    targetAddress,
    plan,
    {},
    mockApi,
    existingFolders
  );

  assert.equal(result.methodsUpdated, 1);
  assert.equal(patchCalls.length, 1);
  assert.equal(patchCalls[0].path, '/endpoints/ep-get-order');
  assert.equal(patchCalls[0].body.config.server_address, '{{LOCAL_GRPC_URL}}');
});

test('executeReflectionSync: batches endpoints in chunks of 50 and reports progress', async () => {
  const batchCalls: any[] = [];
  const mockApi = {
    post: async (path: string, body: any) => {
      if (path.includes('/endpoints/batch')) {
        batchCalls.push(body.endpoints);
      }
      return { id: 'mock-id' };
    },
    patch: async () => ({}),
    delete: async () => ({}),
  };

  const methodsToCreate: any[] = [];
  for (let i = 0; i < 110; i++) {
    methodsToCreate.push({
      folderId: 'f-exist',
      serviceName: 'BigService',
      methodName: `Method${i}`,
      streamType: 'unary',
    });
  }

  const plan = {
    servicesToDelete: [],
    servicesToCreate: [],
    methodsToCreate,
    methodsToDelete: [],
    methodsToUpdate: [],
  };

  const progressUpdates: any[] = [];
  const result = await executeReflectionSync(
    'col-1',
    'root-1',
    'localhost:9091',
    plan,
    {},
    mockApi,
    [],
    (info) => progressUpdates.push(info)
  );

  assert.equal(result.methodsCreated, 110);
  // 110 endpoints in chunks of 50 = 3 chunks (50, 50, 10)
  assert.equal(batchCalls.length, 3);
  assert.equal(batchCalls[0].length, 50);
  assert.equal(batchCalls[1].length, 50);
  assert.equal(batchCalls[2].length, 10);
  assert.ok(progressUpdates.length >= 3);
  assert.ok(progressUpdates.some((p) => typeof p === 'object' && p.percent === 100));
});

test('executeReflectionSync: respects abort signal and halts execution cleanly', async () => {
  const calls: string[] = [];
  const mockApi = {
    post: async (path: string) => {
      calls.push(path);
      return { id: 'mock' };
    },
    patch: async (path: string) => {
      calls.push(path);
      return {};
    },
    delete: async (path: string) => {
      calls.push(path);
      return {};
    },
  };

  const plan = {
    servicesToDelete: [{ folderId: 'f-1', serviceName: 'Svc1' }],
    servicesToCreate: [],
    methodsToCreate: [{ folderId: 'f-1', serviceName: 'Svc1', methodName: 'M1', streamType: 'unary' as const }],
    methodsToDelete: [],
    methodsToUpdate: [],
  };

  const abortSignal = { aborted: true };
  const result = await executeReflectionSync(
    'col-1',
    'root-1',
    'localhost:9091',
    plan,
    {},
    mockApi,
    [],
    undefined,
    abortSignal
  );

  assert.equal(result.servicesDeleted, 0);
  assert.equal(result.methodsCreated, 0);
  assert.equal(calls.length, 0);
});
