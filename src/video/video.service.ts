import { Injectable } from '@nestjs/common';
import { AccessService } from '../access/access.service';
import { AuditContext } from '../audit/audit-context';
import { AppException } from '../common/app-exception';
import type { AuthUser } from '../common/request-context';
import { PrismaService } from '../prisma/prisma.service';
import {
  JOIN_CLOSES_AFTER_END_MINUTES,
  JOIN_OPENS_MINUTES,
} from '../scheduling/scheduling.service';
import { VideoProvider } from './video.provider';

/** A participant counts as "in the room" while their heartbeat is this fresh. */
const PRESENCE_TTL_MS = 30_000;

@Injectable()
export class VideoService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: AccessService,
    private readonly video: VideoProvider,
  ) {}

  /** Only the appointment's patient and its provider can join. */
  private async participant(actor: AuthUser, id: string) {
    const a = await this.prisma.appointment.findUnique({
      where: { id },
      include: {
        provider: { select: { displayName: true } },
        patient: { select: { firstName: true, lastName: true } },
      },
    });
    if (!a) throw AppException.notFound('Appointment');
    await this.access.assertOnly(actor, a.patientId, 'appointments.read', {
      resource: 'VideoVisit',
      resourceId: id,
    });
    const role =
      actor.patientId === a.patientId
        ? 'patient'
        : actor.providerId === a.providerId
          ? 'provider'
          : null;
    if (!role) {
      AuditContext.deny(a.patientId, {
        resource: 'VideoVisit',
        resourceId: id,
        reason: 'not a participant',
      });
      throw AppException.forbidden('Only the patient and their provider can join this visit');
    }
    if (a.mode !== 'TELEHEALTH') throw AppException.badRequest('This is an in-person visit');
    if (!['BOOKED', 'CHECKED_IN'].includes(a.status))
      throw AppException.conflict('This visit is no longer active');
    return { a, role } as const;
  }

  private window(a: { startsAt: Date; endsAt: Date }) {
    return {
      opens: new Date(a.startsAt.getTime() - JOIN_OPENS_MINUTES * 60_000),
      closes: new Date(a.endsAt.getTime() + JOIN_CLOSES_AFTER_END_MINUTES * 60_000),
    };
  }

  /** Creates the room on first join (inside the window) and returns how to join it. */
  async join(actor: AuthUser, id: string) {
    const { a, role } = await this.participant(actor, id);
    const { opens, closes } = this.window(a);
    const now = new Date();
    if (now < opens)
      throw AppException.policy(`The visit opens ${JOIN_OPENS_MINUTES} minutes before the start`, {
        opensAt: opens,
      });
    if (now > closes) throw AppException.policy('This visit has ended');

    let room =
      a.videoRoomName && a.videoRoomUrl ? { name: a.videoRoomName, url: a.videoRoomUrl } : null;
    if (!room) {
      room = await this.video.createRoom(a.id, opens, closes);
      // Only the first joiner's room is kept, even if both create one at once.
      await this.prisma.appointment.updateMany({
        where: { id: a.id, videoRoomName: null },
        data: { videoRoomName: room.name, videoRoomUrl: room.url },
      });
      const stored = await this.prisma.appointment.findUniqueOrThrow({ where: { id: a.id } });
      room = { name: stored.videoRoomName!, url: stored.videoRoomUrl! };
    }
    const name =
      role === 'provider' ? a.provider.displayName : `${a.patient.firstName} ${a.patient.lastName}`;
    const info = await this.video.join(room, {
      name,
      isOwner: role === 'provider',
      expires: closes,
    });
    await this.heartbeat(a.id, role);
    AuditContext.touch(a.patientId, { resource: 'VideoVisit', resourceId: a.id, fields: ['room'] });
    return { ...info, role, closesAt: closes, ...(await this.presence(a.id)) };
  }

  /** Waiting-room heartbeat: who else is here? (Audited on join, not on every beat.) */
  async ping(actor: AuthUser, id: string) {
    const { a, role } = await this.participant(actor, id);
    await this.heartbeat(a.id, role);
    return this.presence(a.id);
  }

  private async heartbeat(id: string, role: 'patient' | 'provider') {
    await this.prisma.appointment.update({
      where: { id },
      data: role === 'patient' ? { patientJoinedAt: new Date() } : { providerJoinedAt: new Date() },
    });
  }

  private async presence(id: string) {
    const a = await this.prisma.appointment.findUniqueOrThrow({
      where: { id },
      select: { patientJoinedAt: true, providerJoinedAt: true },
    });
    const fresh = (d: Date | null) => !!d && Date.now() - d.getTime() < PRESENCE_TTL_MS;
    return { patientPresent: fresh(a.patientJoinedAt), providerPresent: fresh(a.providerJoinedAt) };
  }
}
