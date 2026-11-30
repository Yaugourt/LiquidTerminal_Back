import type { NextFunction, Request, Response } from 'express';
import { callerMeter, classifyCaller, isCallerMeterEnabled, NO_ROUTE } from '../utils/caller-meter';
import { rateLimitKeyForIp } from '../utils/client-ip';

/** The route a request was answered by, as its pattern: `GET /indexer/fills/user/:address`. */
export function routeKey(req: Request): string {
  const route = req.route as { path?: unknown } | undefined;
  if (!route) return `${req.method} ${NO_ROUTE}`;
  const path = typeof route.path === 'string' ? route.path : String(route.path);
  return `${req.method} ${req.baseUrl}${path === '/' && req.baseUrl ? '' : path}`;
}

/**
 * Counts each request once it is answered (see caller-meter.ts): who called,
 * which route, from which client. Mounted first so that a request refused by
 * a later middleware is counted too. It reads headers and adds to a map:
 * nothing is awaited, and nothing a request does depends on it.
 *
 * A preflight (OPTIONS) is the browser asking permission, not a call: not
 * counted. A stream (SSE) is counted when it ends.
 */
export function callerMeterMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (req.method === 'OPTIONS' || !isCallerMeterEnabled()) {
    next();
    return;
  }
  let counted = false;
  const count = (): void => {
    if (counted) return;
    counted = true;
    try {
      callerMeter.record(classifyCaller(req.headers), routeKey(req), rateLimitKeyForIp(req.ip ?? ''));
    } catch {
      // Counting must never break a response that has already been sent.
    }
  };
  res.once('finish', count);
  // A client that left before the answer: still a request it made.
  res.once('close', count);
  next();
}
