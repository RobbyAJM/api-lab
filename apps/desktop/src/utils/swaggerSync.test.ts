import test from 'node:test';
import assert from 'node:assert/strict';
import {
  planSwaggerSync,
  executeSwaggerSync,
} from './swaggerSync.ts';
import type { CollectionFolder, Endpoint } from '@api-lab/api-types';
import type { ParsedSwaggerSpec } from './swaggerParser.ts';

test('executeSwaggerSync: executes deletes, creations, and patches', async () => {
  const deletes: string[] = [];
  const posts: { path: string; body: any }[] = [];
  const patches: { path: string; body: any }[] = [];

  const mockApi = {
    delete: async (path: string) => deletes.push(path),
    post: async (path: string, body: any) => {
      posts.push({ path, body });
      return { id: 'new-id', ...body };
    },
    patch: async (path: string, body: any) => {
      patches.push({ path, body });
      return { id: 'patched-id', ...body };
    },
  };

  const plan = {
    servicesToDelete: [{ folderId: 'folder-del', serviceName: 'OldService' }],
    servicesToCreate: [
      {
        name: 'NewService',
        endpoints: [
          {
            name: 'NewEndpoint',
            method: 'GET',
            path: '/test',
            fullUrl: 'http://localhost/test',
            serviceTag: 'NewService',
            queryParams: [] as [string, string][],
            headers: {},
            bodyType: 'none' as const,
            body: '',
          },
        ],
      },
    ],
    endpointsToCreate: [
      {
        folderId: 'existing-folder',
        serviceName: 'AuthAPI',
        endpoint: {
          name: 'ExtraEndpoint',
          method: 'GET',
          path: '/extra',
          fullUrl: 'http://localhost/extra',
          serviceTag: 'AuthAPI',
          queryParams: [] as [string, string][],
          headers: {},
          bodyType: 'none' as const,
          body: '',
        },
      },
    ],
    endpointsToDelete: [{ endpointId: 'ep-del', endpointName: 'OldEndpoint' }],
    endpointsToUpdate: [
      {
        endpoint: { id: 'ep-up', name: 'UpdateMe' } as any,
        newConfig: { method: 'POST' },
      },
    ],
  };

  const result = await executeSwaggerSync('coll-1', 'root-1', plan, mockApi);

  assert.equal(result.deletedEndpointsCount, 1);
  assert.equal(result.deletedServicesCount, 1);
  assert.equal(result.createdServicesCount, 1);
  assert.equal(result.createdEndpointsCount, 2); // 1 from NewService, 1 from endpointsToCreate
  assert.equal(result.updatedEndpointsCount, 1);

  assert.ok(deletes.includes('/endpoints/ep-del'));
  assert.ok(deletes.includes('/folders/folder-del'));
  assert.ok(patches.some((p) => p.path === '/endpoints/ep-up'));
  assert.ok(posts.some((p) => p.path === '/collections/coll-1/endpoints/batch'));
});

test('planSwaggerSync & executeSwaggerSync: updates endpoint name when name was legacy summary', async () => {
  const rootFolderId = 'root-swagger';
  const existingFolders: CollectionFolder[] = [
    {
      id: 'f-auth',
      collection_id: 'coll-1',
      parent_folder_id: rootFolderId,
      name: 'AuthAPI',
      sort_order: 0,
      created_at: '',
      updated_at: '',
    },
  ];

  const existingEndpoints: Endpoint[] = [
    {
      id: 'ep-login',
      collection_id: 'coll-1',
      folder_id: 'f-auth',
      name: 'Logs user into system', // Legacy summary as name
      protocol: 'http',
      config: {
        method: 'POST',
        url: 'https://api.example.com/auth/login',
        summary: 'Logs user into system',
      },
      sort_order: 0,
      version: 1,
      created_at: '',
      updated_at: '',
    },
  ];

  const freshSpec: ParsedSwaggerSpec = {
    title: 'Auth',
    version: '1.0.0',
    baseUrl: 'https://api.example.com',
    services: [
      {
        name: 'AuthAPI',
        endpoints: [
          {
            name: 'loginUser', // operationId
            method: 'POST',
            path: '/auth/login',
            fullUrl: 'https://api.example.com/auth/login',
            serviceTag: 'AuthAPI',
            summary: 'Logs user into system',
            queryParams: [],
            headers: {},
            bodyType: 'none',
            body: '',
          },
        ],
      },
    ],
  };

  const plan = planSwaggerSync(rootFolderId, existingFolders, existingEndpoints, freshSpec);
  assert.equal(plan.endpointsToUpdate.length, 1);
  assert.equal(plan.endpointsToUpdate[0].newName, 'loginUser');

  const patches: { path: string; body: any }[] = [];
  const mockApi = {
    delete: async () => {},
    post: async () => ({ id: 'new' }),
    patch: async (path: string, body: any) => {
      patches.push({ path, body });
      return body;
    },
  };

  await executeSwaggerSync('coll-1', rootFolderId, plan, mockApi);
  assert.equal(patches.length, 1);
  assert.equal(patches[0].path, '/endpoints/ep-login');
  assert.equal(patches[0].body.name, 'loginUser');
});

test('executeSwaggerSync: batches endpoints in chunks of 50 and reports progress', async () => {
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

  const endpointsToCreate: any[] = [];
  for (let i = 0; i < 115; i++) {
    endpointsToCreate.push({
      folderId: 'f-exist',
      serviceName: 'BigService',
      endpoint: {
        name: `Endpoint${i}`,
        method: 'GET',
        path: `/path/${i}`,
        fullUrl: `http://localhost/path/${i}`,
        serviceTag: 'BigService',
        queryParams: [],
        headers: {},
        bodyType: 'none',
        body: '',
      },
    });
  }

  const plan = {
    servicesToDelete: [],
    servicesToCreate: [],
    endpointsToCreate,
    endpointsToDelete: [],
    endpointsToUpdate: [],
  };

  const progressUpdates: any[] = [];
  const result = await executeSwaggerSync(
    'col-1',
    'root-1',
    plan,
    mockApi,
    (info) => progressUpdates.push(info)
  );

  assert.equal(result.createdEndpointsCount, 115);
  // 115 endpoints in chunks of 50 = 3 chunks (50, 50, 15)
  assert.equal(batchCalls.length, 3);
  assert.equal(batchCalls[0].length, 50);
  assert.equal(batchCalls[1].length, 50);
  assert.equal(batchCalls[2].length, 15);
  assert.ok(progressUpdates.length >= 3);
  assert.ok(progressUpdates.some((p) => typeof p === 'object' && p.percent === 100));
});

test('executeSwaggerSync: respects abort signal and halts execution cleanly', async () => {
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
    endpointsToCreate: [{ folderId: 'f-1', serviceName: 'Svc1', endpoint: { name: 'E1', method: 'GET', path: '/e1', fullUrl: 'http://localhost/e1', serviceTag: 'Svc1', queryParams: [], headers: {}, bodyType: 'none' as const, body: '' } }],
    endpointsToDelete: [],
    endpointsToUpdate: [],
  };

  const abortSignal = { aborted: true };
  const result = await executeSwaggerSync(
    'col-1',
    'root-1',
    plan,
    mockApi,
    undefined,
    abortSignal
  );

  assert.equal(result.deletedServicesCount, 0);
  assert.equal(result.createdEndpointsCount, 0);
  assert.equal(calls.length, 0);
});

