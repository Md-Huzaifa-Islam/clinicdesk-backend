import {
  applyDecorators,
  createParamDecorator,
  ExecutionContext,
  SetMetadata,
} from '@nestjs/common';
import { ApiOperation } from '@nestjs/swagger';
import type { AuditAction } from '@prisma/client';
import type { Capability } from '../shared';
import { AppException } from './app-exception';
import { AUDIT_PHI, IS_PUBLIC, NOT_PHI, REQUIRED_CAPABILITY, STAFF_ONLY } from './metadata';
import type { AppRequest, AuthUser } from './request-context';

/** Skip authentication for a route or controller. */
export const Public = () => SetMetadata(IS_PUBLIC, true);

/** Staff workspace routes: patients use their own `/me/...` routes instead. */
export const StaffOnly = () => SetMetadata(STAFF_ONLY, true);

/** The caller's role must grant `capability` in the access matrix (any scope but `none`). */
export const Require = (capability: Capability) => SetMetadata(REQUIRED_CAPABILITY, capability);

export interface AuditPhiOptions {
  resource: string;
  action: AuditAction;
}

/**
 * Marks a route as touching PHI. The audit interceptor writes one event per patient the
 * handler touched (recorded through `AuditContext`), after success and before responding.
 * Every route must carry either this or `@NotPhi()`; a meta-test enforces it.
 */
export const AuditPhi = (resource: string, action: AuditAction) =>
  applyDecorators(
    SetMetadata(AUDIT_PHI, { resource, action } satisfies AuditPhiOptions),
    ApiOperation({
      description: `PHI: every call is written to the audit log as ${action} ${resource}.`,
    }),
  );

/** Declares that a route never returns or changes PHI, with the reason (shown in the meta-test). */
export const NotPhi = (reason: string) => SetMetadata(NOT_PHI, reason);

export const CurrentUser = createParamDecorator((_: unknown, ctx: ExecutionContext): AuthUser => {
  const user = ctx.switchToHttp().getRequest<AppRequest>().user;
  if (!user) throw AppException.unauthenticated();
  return user;
});

/** Client IP (honours one trusted proxy hop via Express `trust proxy`). */
export const ClientIp = createParamDecorator(
  (_: unknown, ctx: ExecutionContext): string | null =>
    ctx.switchToHttp().getRequest<AppRequest>().ip ?? null,
);
