import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { actorFields, AuditService } from '../audit/audit.service';
import { AppException } from '../common/app-exception';
import type { AuditPhiOptions } from '../common/decorators';
import { AUDIT_PHI, REQUIRED_CAPABILITY, STAFF_ONLY } from '../common/metadata';
import type { AppRequest } from '../common/request-context';
import { can, type Capability } from '../shared';

/**
 * Role-level check from the access matrix (`@Require(capability)`). Patient-level checks
 * (own record, care relationship) happen in AccessService. A refused PHI route is audited
 * here because guards run before the audit interceptor.
 */
@Injectable()
export class CapabilityGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly audit: AuditService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const capability = this.reflector.get<Capability | undefined>(
      REQUIRED_CAPABILITY,
      context.getHandler(),
    );
    const staffOnly = this.reflector.getAllAndOverride<boolean>(STAFF_ONLY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!capability && !staffOnly) return true;
    const req = context.switchToHttp().getRequest<AppRequest>();
    if (!req.user) throw AppException.unauthenticated();
    const roleOk = !staffOnly || req.user.role !== 'PATIENT';
    if (roleOk && (!capability || can(req.user.role, capability))) return true;

    const phi = this.reflector.get<AuditPhiOptions | undefined>(AUDIT_PHI, context.getHandler());
    if (phi) {
      const params = req.params as Record<string, string | undefined>;
      const ua = req.headers['user-agent'];
      await this.audit.append([
        {
          ...actorFields(req.user),
          patientId: isUuid(params.patientId) ? params.patientId : null,
          resource: phi.resource,
          resourceId: params.id ?? null,
          action: phi.action,
          outcome: 'DENIED',
          reason: roleOk ? `role ${req.user.role} lacks ${capability}` : 'staff-only route',
          ip: req.ip ?? null,
          userAgent: typeof ua === 'string' ? ua : null,
        },
      ]);
    }
    throw AppException.forbidden();
  }
}

function isUuid(v: string | undefined): v is string {
  return !!v && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
}
