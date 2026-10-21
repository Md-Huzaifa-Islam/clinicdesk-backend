import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { DEFAULT_POLICIES, policiesSchema, type Policies } from '../shared';

const POLICIES_KEY = 'policies';

@Injectable()
export class SettingsService {
  constructor(private readonly prisma: PrismaService) {}

  async policies(): Promise<Policies> {
    const row = await this.prisma.setting.findUnique({ where: { key: POLICIES_KEY } });
    const parsed = policiesSchema.safeParse({
      ...DEFAULT_POLICIES,
      ...((row?.value as object | null) ?? {}),
    });
    return parsed.success ? parsed.data : DEFAULT_POLICIES;
  }

  async updatePolicies(input: Policies): Promise<Policies> {
    const value = input as unknown as Prisma.InputJsonValue;
    await this.prisma.setting.upsert({
      where: { key: POLICIES_KEY },
      create: { key: POLICIES_KEY, value },
      update: { value },
    });
    return this.policies();
  }
}
