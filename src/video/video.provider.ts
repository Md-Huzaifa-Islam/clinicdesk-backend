import type { Env } from '../config/env';

export interface VideoRoom {
  name: string;
  url: string;
}

export interface JoinInfo {
  provider: 'mock' | 'daily';
  roomUrl: string;
  /** Daily meeting token (owner for the clinician); absent for the mock. */
  token?: string;
}

export abstract class VideoProvider {
  abstract readonly name: 'mock' | 'daily';
  abstract createRoom(appointmentId: string, opens: Date, expires: Date): Promise<VideoRoom>;
  abstract join(
    room: VideoRoom,
    participant: { name: string; isOwner: boolean; expires: Date },
  ): Promise<JoinInfo>;
}

/** Placeholder room rendered by the web app (camera preview, waiting room, presence). */
export class MockVideoProvider extends VideoProvider {
  readonly name = 'mock';
  constructor(private readonly appUrl: string) {
    super();
  }
  async createRoom(appointmentId: string): Promise<VideoRoom> {
    return { name: `mock-${appointmentId}`, url: `${this.appUrl}/portal/visit/${appointmentId}` };
  }
  async join(room: VideoRoom): Promise<JoinInfo> {
    return { provider: 'mock', roomUrl: room.url };
  }
}

/** Daily.co REST API: private room with not-before/expiry, per-participant meeting tokens. */
export class DailyVideoProvider extends VideoProvider {
  readonly name = 'daily';
  constructor(
    private readonly env: Env,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    super();
  }

  private async call(path: string, body: unknown) {
    const res = await this.fetchImpl(`https://api.daily.co/v1${path}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.env.DAILY_API_KEY}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`Daily responded ${res.status}`);
    return (await res.json()) as Record<string, unknown>;
  }

  async createRoom(appointmentId: string, opens: Date, expires: Date): Promise<VideoRoom> {
    const out = await this.call('/rooms', {
      name: `cd-${appointmentId.slice(0, 18)}`,
      privacy: 'private',
      properties: {
        nbf: Math.floor(opens.getTime() / 1000),
        exp: Math.floor(expires.getTime() / 1000),
        enable_prejoin_ui: true,
        enable_knocking: true,
      },
    });
    return { name: String(out.name), url: String(out.url) };
  }

  async join(
    room: VideoRoom,
    p: { name: string; isOwner: boolean; expires: Date },
  ): Promise<JoinInfo> {
    const out = await this.call('/meeting-tokens', {
      properties: {
        room_name: room.name,
        user_name: p.name,
        is_owner: p.isOwner,
        exp: Math.floor(p.expires.getTime() / 1000),
      },
    });
    return { provider: 'daily', roomUrl: room.url, token: String(out.token) };
  }
}
