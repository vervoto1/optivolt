import { createHash, timingSafeEqual } from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';

/** Home Assistant's ingress proxy (the Supervisor) on the add-on network. It has checked the user's login. */
const INGRESS_PROXY = '172.30.32.2';

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** An empty or blank token counts as not configured, so it can never be the password. */
const configuredToken = (): string => (process.env.API_TOKEN ?? '').trim();

const isAddon = (): boolean => !!process.env.SUPERVISOR_TOKEN;

/** Address of the TCP peer, with IPv4-mapped IPv6 (::ffff:a.b.c.d) written as IPv4. Never taken from a header. */
const peerAddress = (req: Request): string =>
  (req.socket.remoteAddress ?? '').replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '');

const isLoopback = (address: string): boolean => address === '::1' || address.startsWith('127.');

/** The token in an Authorization header: the Bearer value, or the Basic password (any user name). */
function readCredentials(header = ''): { scheme: string; token: string } {
  const [, scheme = '', value = ''] = /^(bearer|basic) +(.+)$/i.exec(header) ?? [];
  if (scheme.toLowerCase() === 'basic') {
    const [, password = ''] = /^[^:]*:(.*)$/s.exec(Buffer.from(value, 'base64').toString('utf8')) ?? [];
    return { scheme: 'basic', token: password.trim() };
  }
  // Node hands header bytes over as latin1; the token itself is UTF-8.
  return { scheme: 'bearer', token: Buffer.from(value, 'latin1').toString('utf8').trim() };
}

const sha256 = (text: string): Buffer => createHash('sha256').update(text).digest();

/** Constant time: the hashes always have the same length, so not even the token's length shows. */
const sameToken = (given: string, wanted: string): boolean => timingSafeEqual(sha256(given), sha256(wanted));

/**
 * Whether a browser says that a page from another origin made this request.
 * Browsers send Sec-Fetch-Site only over https and to localhost; over plain
 * http the Origin of every POST/PATCH/DELETE has to do. A client that is not a
 * browser (Home Assistant's rest_command, curl) sends neither.
 */
function isFromAnotherSite(req: Request): boolean {
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined) return site !== 'same-origin' && site !== 'none';
  const { origin, host } = req.headers;
  if (origin === undefined) return false;
  return !URL.canParse(origin) || new URL(origin).host !== host;
}

/**
 * Who may talk to the server. Mounted before express.json(), so that the body
 * of a refused request is never parsed, and before the static page.
 *
 * Without a token only the add-on refuses: standalone stays open, with
 * `accessWarning()` in the log.
 */
export function accessGuard(req: Request, res: Response, next: NextFunction): void {
  const token = configuredToken();
  if (!token && !isAddon()) return next();

  const peer = peerAddress(req);
  if (peer === INGRESS_PROXY) return next();
  // The image's HEALTHCHECK.
  if (isLoopback(peer) && req.method === 'GET' && req.path === '/health') return next();

  const given = readCredentials(req.headers.authorization);
  if (token && sameToken(given.token, token)) {
    // A browser adds a stored Basic login to any request to this server, also
    // to one that a page on another site makes. Nothing sends Bearer by itself.
    if (given.scheme === 'basic' && !READ_METHODS.has(req.method) && isFromAnotherSite(req)) {
      res.status(403).json({ error: 'Cross-site request refused' });
      return;
    }
    return next();
  }

  res.set('WWW-Authenticate', 'Basic realm="Login", charset="UTF-8"');
  res.status(401).json({
    error: token ? 'Unauthorized' : 'No API token is set. Set api_token in the add-on configuration and restart the add-on.',
  });
}

/** What to log once at startup when no token is set; null when there is one. */
export function accessWarning(): string | null {
  if (configuredToken()) return null;
  return isAddon()
    ? '[access] No api_token is set: only Home Assistant (ingress) can use OptiVolt. Direct requests to the port get a 401.'
    : '[access] API_TOKEN is not set: anyone who can reach this port can change settings and control the battery. '
      + 'Set API_TOKEN, or HOST=127.0.0.1 to serve only this machine.';
}
