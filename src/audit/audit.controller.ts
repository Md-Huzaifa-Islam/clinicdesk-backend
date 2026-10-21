import { Controller, Get, Query, Req, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { createZodDto } from 'nestjs-zod';
import { AuditPhi, NotPhi, Require } from '../common/decorators';
import { auditQuerySchema } from '../shared';
import { AuditContext } from './audit-context';
import { actorFields, AuditService } from './audit.service';
import type { AppRequest } from '../common/request-context';

class AuditQueryDto extends createZodDto(auditQuerySchema) {}

@ApiTags('admin: audit')
@ApiBearerAuth()
@Controller('audit')
export class AuditController {
  constructor(private readonly audit: AuditService) {}

  /** Audit rows name patients and what was accessed, so reading them is itself audited. */
  @Require('admin.manage')
  @AuditPhi('AuditLog', 'READ')
  @Get()
  async list(@Query() q: AuditQueryDto) {
    const page = await this.audit.list(q);
    AuditContext.touch(q.patientId ?? null, {
      resourceId: q.patientId ? `patient:${q.patientId}` : 'query',
    });
    return page;
  }

  @Require('admin.manage')
  @AuditPhi('AuditLog', 'EXPORT')
  @Get('export.csv')
  @ApiOperation({ summary: 'CSV of the filtered audit log (formula-injection safe)' })
  async exportCsv(@Query() q: AuditQueryDto, @Req() req: AppRequest, @Res() res: Response) {
    // Written before streaming: with @Res the interceptor only runs after the body is sent.
    await this.audit.append([
      {
        ...actorFields(req.user),
        patientId: q.patientId ?? null,
        resource: 'AuditLog',
        resourceId: 'export.csv',
        action: 'EXPORT',
        ip: req.ip ?? null,
      },
    ]);
    res.setHeader('content-type', 'text/csv; charset=utf-8');
    res.setHeader(
      'content-disposition',
      `attachment; filename="clinicdesk-audit-${new Date().toISOString().slice(0, 10)}.csv"`,
    );
    for await (const line of this.audit.csvRows(q)) res.write(line);
    res.end();
  }

  @Require('admin.manage')
  @NotPhi('returns hashes and counts only')
  @Get('verify-chain')
  @ApiOperation({ summary: 'Recompute the hash chain; reports the first tampered or missing row' })
  verify() {
    return this.audit.verifyChain();
  }
}
