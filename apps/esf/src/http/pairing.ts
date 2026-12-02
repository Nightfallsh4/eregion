import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

const TICKET_TTL = 5 * 60_000;
const SESSION_TTL = 12 * 60 * 60_000;
const nonce = () => randomBytes(32).toString('base64url');

function equal(a: string, b: string) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function pairing(secret: Buffer, origin: string, instanceId: string) {
  const cookieName = `esf_${instanceId.slice(0, 24)}`;
  const mac = (tag: string, input: string) => createHmac('sha256', secret)
    .update(`${tag}\0${origin}\0${input}`).digest('base64url');
  let ticket: { value: string; expires: number } | undefined;
  return {
    mint() {
      ticket = { value: nonce(), expires: Date.now() + TICKET_TTL };
      return ticket.value;
    },
    redeem(value: unknown) {
      if (!ticket || ticket.expires <= Date.now() || typeof value !== 'string' || !equal(ticket.value, value)) return null;
      ticket = undefined;
      const session = `${Date.now() + SESSION_TTL}.${nonce()}`;
      return {
        csrf: mac('csrf', session),
        cookie: `${cookieName}=${session}.${mac('session', session)}; Path=/; HttpOnly; SameSite=Strict`,
      };
    },
    authenticate(req: IncomingMessage) {
      const raw = req.headers.cookie?.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${cookieName}=`));
      const value = raw?.slice(cookieName.length + 1);
      if (!value || !/^\d{13,16}\.[\w-]{43}\.[\w-]{43}$/.test(value)) return null;
      const index = value.lastIndexOf('.');
      const session = value.slice(0, index);
      if (Number(session.split('.')[0]) <= Date.now() || !equal(mac('session', session), value.slice(index + 1))) return null;
      return mac('csrf', session);
    },
  };
}

export function validCsrf(expected: string, value: string | string[] | undefined): boolean {
  return typeof value === 'string' && equal(expected, value);
}
