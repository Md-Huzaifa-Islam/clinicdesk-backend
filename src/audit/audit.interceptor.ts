import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { catchError, from, mergeMap, type Observable } from 'rxjs';
import type { AuditPhiOptions } from '../common/decorators';
import { AUDIT_PHI } from '../common/metadata';
import type { AppRequest } from '../common/request-context';
import { AuditContext, type AuditTouch } from './audit-context';
import { actorFields, AuditService, type AuditInput } from './audit.service';

/**
 * Writes the audit events for `@AuditPhi` routes. Success: one ALLOWED event per touched
 * patient, written BEFORE the response leaves (if the write fails the caller gets a 500,
 * never unaudited PHI). Failure: the DENIED attempts recorded by AccessService.
 */
@Injectable()
export class AuditInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly audit: AuditService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const meta = this.reflector.get<AuditPhiOptions | undefined>(AUDIT_PHI, context.getHandler());
    if (!meta || context.getType() !== 'http') return next.handle();
    const req = context.switchToHttp().getRequest<AppRequest>();

    return next.handle().pipe(
      mergeMap((data) =>
        from(
          (async () => {
            const { touches, denied } = AuditContext.drain();
            await this.audit.append([
              ...this.events(req, meta, denied),
              ...this.events(req, meta, touches),
            ]);
            return data;
          })(),
        ),
      ),
      catchError((err) =>
        from(
          (async () => {
            const { denied } = AuditContext.drain();
            await this.audit.append(this.events(req, meta, denied));
            throw err;
          })(),
        ),
      ),
    );
  }

  private events(req: AppRequest, meta: AuditPhiOptions, touches: AuditTouch[]): AuditInput[] {
    const ua = req.headers['user-agent'];
    return touches.map((t) => ({
      ...actorFields(req.user),
      patientId: t.patientId,
      resource: t.resource ?? meta.resource,
      resourceId: t.resourceId ?? null,
      action: t.action ?? meta.action,
      outcome: t.outcome ?? 'ALLOWED',
      fields: t.fields ?? [],
      ip: req.ip ?? null,
      userAgent: typeof ua === 'string' ? ua : null,
      reason: t.reason ?? null,
    }));
  }
}
