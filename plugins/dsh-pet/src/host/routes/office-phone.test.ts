import assert from 'node:assert/strict';
import { test } from 'node:test';

import { handleOfficePhoneRoutes } from './office-phone.ts';
import type { PetRouteDeps } from './types.ts';

test('office-phone delegates only validated explicit actions to the toolbox', async () => {
  const requests: unknown[] = [];
  const deps = {
    optionalService: () => ({
      petPhone: async (request: unknown) => {
        requests.push(request);
        return { ok: true, status: 'idle' };
      },
    }),
  } as unknown as PetRouteDeps;
  const route = {
    rest: 'office-phone',
    url: new URL('http://localhost/dsh-pet-7340/office-phone'),
  };

  await handleOfficePhoneRoutes(deps, { ...route, method: 'GET' });
  for (const body of ['{', '{"action":"dial","target":"  "}', '{"action":"hangup","target":"1234"}']) {
    await handleOfficePhoneRoutes(deps, { ...route, method: 'POST', body });
  }
  await handleOfficePhoneRoutes(deps, { ...route, method: 'POST', body: '{"action":"dial","target":" 张三 "}' });
  await handleOfficePhoneRoutes(deps, { ...route, method: 'POST', body: '{"action":"hangup"}' });
  assert.deepEqual(requests, [{ action: 'status' }, { action: 'dial', target: '张三' }, { action: 'hangup' }]);
});
