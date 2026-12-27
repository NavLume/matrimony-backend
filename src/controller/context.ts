import type { Tenant, Principal } from '../bo/identity.js';
import type { PlatformOperator } from '../super-admin/bo/platform.js';
declare module 'fastify' {
  interface FastifyRequest {
    tenant: Tenant | null;
    principal: Principal | null;
    /** Only on the platform owners' panel; never set together with a tenant or a principal. */
    operator: PlatformOperator | null;
    canonicalOrigin: string;
  }
  interface FastifyContextConfig {
    public?: boolean;
    roles?: Principal['role'][];
    tenantRequired?: boolean;
    /** The public site's own page: `tenant` carries the published stories and may be half a minute old. */
    publicSite?: boolean;
    /** A route of the platform owners' panel: part of signing in, or for a signed-in operator. */
    platform?: 'sign-in' | 'operator';
  }
}
export {};
