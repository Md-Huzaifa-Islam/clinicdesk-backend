import { Injectable, Logger } from '@nestjs/common';

export interface AutomationReport {
  [job: string]: number;
}

/** Time-based jobs (spec §4.3). Each job is idempotent, so overlapping runs are harmless. */
@Injectable()
export class AutomationsService {
  private readonly logger = new Logger(AutomationsService.name);

  async run(now = new Date()): Promise<AutomationReport> {
    void now;
    return {};
  }

  async runLogged(now = new Date()) {
    const report = await this.run(now);
    const sent = Object.values(report).reduce((a, b) => a + b, 0);
    if (sent > 0) this.logger.log({ report }, 'Automations sent notifications');
    return report;
  }
}
