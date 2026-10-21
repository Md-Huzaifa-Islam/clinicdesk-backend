import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Params } from 'nestjs-pino';
import { env } from './config/env';
import { sensitiveFieldNames } from './crypto/fields';

/**
 * Pino config. Request URLs are logged without their query string (patient search terms
 * would otherwise land in logs), and every encrypted field name is redacted wherever it
 * appears in a logged object.
 */
export function redactPaths(): string[] {
  const paths = [
    'req.headers.authorization',
    'req.headers.cookie',
    'req.headers["x-csrf-token"]',
    'res.headers["set-cookie"]',
  ];
  for (const name of sensitiveFieldNames()) paths.push(name, `*.${name}`, `*.*.${name}`);
  return paths;
}

export function pinoParams(service: string): Params {
  return {
    pinoHttp: {
      level: env().LOG_LEVEL,
      genReqId: (req, res) => {
        const incoming = req.headers['x-request-id'];
        const id =
          typeof incoming === 'string' && /^[\w-]{1,64}$/.test(incoming) ? incoming : randomUUID();
        res.setHeader('x-request-id', id);
        return id;
      },
      serializers: {
        req: (req: IncomingMessage & { id?: string }) => ({
          id: req.id,
          method: req.method,
          path: (req.url ?? '').split('?')[0],
        }),
      },
      redact: { paths: redactPaths(), censor: '[redacted]' },
      customProps: () => ({ service }),
      autoLogging: { ignore: (req) => req.url?.startsWith('/api/v1/health') ?? false },
      transport:
        env().NODE_ENV === 'development'
          ? { target: 'pino-pretty', options: { singleLine: true } }
          : undefined,
    },
  };
}
