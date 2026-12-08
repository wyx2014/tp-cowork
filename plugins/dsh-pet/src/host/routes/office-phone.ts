import type { RouteResult } from '../http.ts';
import type { PetRouteDeps, RouteInput } from './types.ts';
import { failResult, invalidJson, methodNotAllowed, okResult } from './result.ts';

type OfficePhoneRequest = { action: 'status' | 'hangup' } | { action: 'dial'; target: string };
interface OfficePhoneService {
  petPhone: (request: OfficePhoneRequest, signal: AbortSignal) => Promise<object>;
}

export async function handleOfficePhoneRoutes(deps: PetRouteDeps, input: RouteInput): Promise<RouteResult | undefined> {
  if (input.rest === 'office-phone') return officePhone(deps, input);
}

async function officePhone(deps: PetRouteDeps, input: RouteInput): Promise<RouteResult> {
  const { method } = input;
  if (method !== 'GET' && method !== 'POST') return methodNotAllowed();
  let request: OfficePhoneRequest = { action: 'status' };
  if (method === 'POST') {
    let payload: { action?: unknown; target?: unknown } | null;
    try {
      payload = JSON.parse(input.body ?? '') as typeof payload;
    } catch {
      return invalidJson();
    }
    if (payload?.action === 'hangup' && payload.target === undefined) {
      request = { action: 'hangup' };
    } else if (
      payload?.action === 'dial' &&
      typeof payload.target === 'string' &&
      payload.target.length <= 254 &&
      payload.target.trim() !== ''
    ) {
      request = { action: 'dial', target: payload.target.trim() };
    } else {
      return failResult('invalid-target', '请输入要拨打的姓名、邮箱或分机号。');
    }
  }
  const skills = deps.optionalService('toolboxSkills') as Partial<OfficePhoneService> | undefined;
  if (typeof skills?.petPhone !== 'function') return failResult('unsupported', '办公电话暂不可用。');
  const timeout = AbortSignal.timeout(35_000);
  const signal = input.signal ? AbortSignal.any([timeout, input.signal]) : timeout;
  return okResult(await skills.petPhone(request, signal), { 'cache-control': 'no-store' });
}
