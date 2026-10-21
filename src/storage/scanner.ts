import { Socket } from 'node:net';

export interface ScanResult {
  clean: boolean;
  detail: string;
}

export abstract class Scanner {
  abstract readonly name: string;
  abstract scan(data: Buffer): Promise<ScanResult>;
}

/** The industry-standard harmless test signature every antivirus flags. */
const EICAR = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';

/** Passes everything except the EICAR test string, so the quarantine path can be demoed. */
export class MockScanner extends Scanner {
  readonly name = 'mock';
  async scan(data: Buffer): Promise<ScanResult> {
    return data.includes(EICAR)
      ? { clean: false, detail: 'Eicar-Test-Signature (mock scanner)' }
      : { clean: true, detail: 'mock scanner: no signature matched' };
  }
}

/** clamd INSTREAM protocol over TCP: zINSTREAM\0, <len><chunk>…, <0>; reply "stream: OK". */
export class ClamavScanner extends Scanner {
  readonly name = 'clamav';
  constructor(
    private readonly host: string,
    private readonly port: number,
    private readonly timeoutMs = 30_000,
  ) {
    super();
  }

  scan(data: Buffer): Promise<ScanResult> {
    return new Promise((resolve, reject) => {
      const socket = new Socket();
      const chunks: Buffer[] = [];
      socket.setTimeout(this.timeoutMs, () => socket.destroy(new Error('clamd timed out')));
      socket.on('data', (c) => chunks.push(c));
      socket.on('error', reject);
      socket.on('close', () => {
        const reply = Buffer.concat(chunks).toString('utf8').replace(/\0/g, '').trim();
        if (!reply) return reject(new Error('clamd closed without a reply'));
        if (reply.endsWith('OK')) resolve({ clean: true, detail: 'clamav: OK' });
        else if (reply.includes('FOUND'))
          resolve({ clean: false, detail: reply.replace(/^stream:\s*/, '') });
        else reject(new Error(`clamd: ${reply}`));
      });
      socket.connect(this.port, this.host, () => {
        socket.write('zINSTREAM\0');
        for (let i = 0; i < data.length; i += 64 * 1024) {
          const chunk = data.subarray(i, i + 64 * 1024);
          const len = Buffer.alloc(4);
          len.writeUInt32BE(chunk.length);
          socket.write(len);
          socket.write(chunk);
        }
        socket.end(Buffer.alloc(4));
      });
    });
  }
}
