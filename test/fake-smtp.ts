import { createServer, type Server, type Socket } from 'node:net';

/** One message a FakeSmtp server accepted. */
export interface SmtpMessage { from: string; to: string[]; data: string; auth: string | null }

/**
 * A tiny SMTP server for tests: plain text on 127.0.0.1, AUTH PLAIN accepted (password "wrong" refused), recipients at
 * refused.example refused. It keeps every message, so tests never touch a real mail server.
 */
export class FakeSmtp {
  readonly messages: SmtpMessage[] = [];
  private server: Server;
  constructor(readonly port: number) {
    this.server = createServer((s) => this.serve(s));
  }
  start(): Promise<void> { return new Promise((r) => this.server.listen(this.port, '127.0.0.1', r)); }
  stop(): Promise<void> { return new Promise((r) => this.server.close(() => r())); }

  private serve(sock: Socket) {
    const say = (line: string) => sock.write(`${line}\r\n`);
    let buf = '';
    let inData = false;
    let cur: SmtpMessage = { from: '', to: [], data: '', auth: null };
    let auth: string | null = null;
    say('220 fake ESMTP');
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      for (;;) {
        if (inData) {
          const end = buf.indexOf('\r\n.\r\n');
          if (end < 0) return;
          cur.data = buf.slice(0, end + 2).replace(/^\.\./gm, '.');
          buf = buf.slice(end + 5);
          inData = false;
          this.messages.push({ ...cur, auth });
          say('250 queued');
          continue;
        }
        const nl = buf.indexOf('\r\n');
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        const up = line.toUpperCase();
        if (up.startsWith('EHLO')) { say('250-fake'); say('250 AUTH PLAIN'); }
        else if (up.startsWith('AUTH PLAIN')) {
          auth = Buffer.from(line.slice(10).trim(), 'base64').toString('utf8');
          say(auth.endsWith('\u0000wrong') ? '535 bad credentials' : '235 ok');
        } else if (up.startsWith('MAIL FROM:')) { cur = { from: line.slice(10).replace(/[<>\s]/g, ''), to: [], data: '', auth: null }; say('250 ok'); }
        else if (up.startsWith('RCPT TO:')) {
          const to = line.slice(8).replace(/[<>\s]/g, '');
          if (to.endsWith('@refused.example')) say('550 no such user');
          else { cur.to.push(to); say('250 ok'); }
        } else if (up === 'DATA') { inData = true; say('354 go ahead'); }
        else if (up === 'QUIT') { say('221 bye'); sock.end(); return; }
        else say('250 ok');
      }
    });
    sock.on('error', () => {});
  }
}

/** The decoded subject and plain-text body of a message (quoted-printable, maybe an encoded-word subject). */
export function readMessage(data: string): { headers: Record<string, string>; subject: string; text: string } {
  const [head, ...rest] = data.split('\r\n\r\n');
  const headers: Record<string, string> = {};
  for (const l of head!.split('\r\n')) { const i = l.indexOf(':'); headers[l.slice(0, i).toLowerCase()] = l.slice(i + 1).trim(); }
  const qp = rest.join('\r\n\r\n').replace(/=\r\n/g, '');
  const text = Buffer.from(qp.replace(/=([0-9A-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16))), 'latin1').toString('utf8');
  const subject = headers.subject!.replace(/=\?utf-8\?q\?(.*?)\?=/gi, (_, w: string) =>
    Buffer.from(w.replace(/_/g, ' ').replace(/=([0-9A-F]{2})/g, (__, h: string) => String.fromCharCode(parseInt(h, 16))), 'latin1').toString('utf8'));
  return { headers, subject, text: text.replace(/\r\n/g, '\n') };
}
