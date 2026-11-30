import type { IncomingHttpHeaders } from 'http';
import type { redisService as RedisService } from '../core/redis.service';
import { matchesAnyKey } from './constant-time-compare';
import { logDeduplicator } from './logDeduplicator';
import { originAccess } from './originAccess';

/**
 * Who calls the API, counted. Nothing here delays, refuses or changes a
 * request: it only counts, so that a limit for unknown callers can be set on
 * what they really do (and on what a real visitor does) rather than guessed.
 *
 * A request is one of:
 * - `front-server`: the front's own server (tiles, page metadata, sitemap). It
 *   sends `X-LT-Caller: <FRONT_SERVER_CALLER_KEY>`; the only class that cannot
 *   be imitated.
 * - `bot`: the Telegram bot, by its `Authorization: Bot <key>`.
 * - `front-browser`: a page of ours, by the `Origin` the browser sends (or the
 *   `Referer` when a request carries no origin, as an image does).
 * - `front-preview`: a preview deployment of the front, the same way.
 * - `other-site`: a browser page of another site.
 * - `unknown`: anything else. A script, a server, an address typed in a
 *   browser, a health check.
 *
 * An origin is what the client says it is: a script can send ours. The key
 * classes are checked first, and the limit that will protect the `front-browser`
 * class has to be the size of a real visitor, which is why the busiest client
 * of each class is kept too.
 *
 * Kept in Redis per UTC hour, for 15 days: requests per class and route
 * (a route is its pattern, `/indexer/fills/user/:address`, never an address),
 * the number of distinct clients per class (a HyperLogLog: no address can be
 * read back from it), and the most requests one client of the class made in a
 * minute.
 */

export type CallerClass = 'front-server' | 'bot' | 'front-browser' | 'front-preview' | 'other-site' | 'unknown';
export const CALLER_CLASSES: readonly CallerClass[] = [
  'front-server',
  'bot',
  'front-browser',
  'front-preview',
  'other-site',
  'unknown',
];

/** The header the front's server puts on its calls. */
export const FRONT_SERVER_HEADER = 'x-lt-caller';
/** A shorter key is ignored: it would be guessable. */
const MIN_KEY_LENGTH = 24;
const FLUSH_INTERVAL_MS = 60_000;
const KEY_TTL_SECONDS = 15 * 24 * 60 * 60;
/** Routes are patterns, a few hundred at most. Past this a process counts the rest under one name. */
const MAX_ROUTES = 1_000;
export const OTHER_ROUTES = '(other routes)';
/** A request no route answered (a 404, or refused before any route). */
export const NO_ROUTE = '(no route)';
/** Clients remembered per minute for the distinct count and the peak; past this the rest of the minute is counted without them. */
const MAX_CLIENTS_A_MINUTE = 50_000;

const REQ_KEY = 'callers:req:';
const CLIENTS_KEY = 'callers:clients:';
const PEAK_KEY = 'callers:peak:';

/** `CALLER_METER_ENABLED=false` stops the counting. Any other value (or none) leaves it on. */
export function isCallerMeterEnabled(): boolean {
  return process.env.CALLER_METER_ENABLED !== 'false';
}

function frontServerKeys(): string[] {
  const key = process.env.FRONT_SERVER_CALLER_KEY;
  return key && key.length >= MIN_KEY_LENGTH ? [key] : [];
}

function botKeys(): string[] {
  return [process.env.TELEGRAM_BOT_API_KEY, process.env.TELEGRAM_BOT_API_KEY_SECONDARY].filter(
    (key): key is string => key != null && key.length >= MIN_KEY_LENGTH
  );
}

function header(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name];
  return typeof value === 'string' ? value : undefined;
}

/** `scheme://host[:port]` of a URL, or undefined when it is not one. */
function originOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

/** The class of a request, from its headers alone. */
export function classifyCaller(headers: IncomingHttpHeaders): CallerClass {
  const serverKey = header(headers, FRONT_SERVER_HEADER);
  if (serverKey && matchesAnyKey(serverKey, frontServerKeys())) return 'front-server';

  const authorization = header(headers, 'authorization');
  if (authorization?.startsWith('Bot ') && matchesAnyKey(authorization.slice(4), botKeys())) return 'bot';

  const origin = header(headers, 'origin') ?? originOf(header(headers, 'referer'));
  if (!origin || origin === 'null') return 'unknown';
  const access = originAccess(origin);
  if (access === 'full') return 'front-browser';
  if (access === 'read') return 'front-preview';
  return 'other-site';
}

/** The UTC hour of a time, as `YYYY-MM-DDTHH`. */
function utcHour(now: number): string {
  return new Date(now).toISOString().slice(0, 13);
}

/**
 * Loaded on first use: importing the Redis service opens its connections, and
 * tests and scripts import this module without wanting Redis.
 */
async function redis(): Promise<typeof RedisService> {
  const { redisService } = await import('../core/redis.service');
  return redisService;
}

export interface CallerHour {
  hour: string;
  /** Requests per class. */
  requests: Record<CallerClass, number>;
  /** Distinct clients per class (an estimate, within about 1 %). */
  clients: Record<CallerClass, number>;
  /** The most requests one client of the class made in one minute of the hour. */
  peakPerMinute: Record<CallerClass, number>;
}

export interface CallerSummary {
  /** The hours asked for, newest first; an hour nothing was counted in is all zeros. */
  hours: CallerHour[];
  /** Requests per route and class over those hours, busiest route first. */
  routes: Array<{ route: string; total: number; byClass: Partial<Record<CallerClass, number>> }>;
}

const zeros = (): Record<CallerClass, number> => ({
  'front-server': 0,
  bot: 0,
  'front-browser': 0,
  'front-preview': 0,
  'other-site': 0,
  unknown: 0,
});

export class CallerMeter {
  /** `class\troute` -> requests since the last flush. */
  private counts = new Map<string, number>();
  /** `class\tclient` -> requests since the last flush. */
  private clients = new Map<string, number>();
  private readonly routes = new Set<string>();
  private timer: NodeJS.Timeout | null = null;

  /** Counts one request. Never throws, never waits. */
  record(callerClass: CallerClass, route: string, client: string): void {
    if (!isCallerMeterEnabled()) return;
    const key = `${callerClass}\t${this.bounded(route)}`;
    this.counts.set(key, (this.counts.get(key) ?? 0) + 1);

    const clientKey = `${callerClass}\t${client}`;
    const seen = this.clients.get(clientKey);
    if (seen !== undefined) this.clients.set(clientKey, seen + 1);
    else if (this.clients.size < MAX_CLIENTS_A_MINUTE) this.clients.set(clientKey, 1);

    this.ensureTimer();
  }

  private bounded(route: string): string {
    if (this.routes.has(route)) return route;
    if (this.routes.size >= MAX_ROUTES) return OTHER_ROUTES;
    this.routes.add(route);
    return route;
  }

  private ensureTimer(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.flush(), FLUSH_INTERVAL_MS);
    this.timer.unref?.();
  }

  /** Adds the last minute to the hour's keys, in one round trip. Public for the tests and the shutdown. */
  async flush(now: number = Date.now()): Promise<void> {
    if (this.counts.size === 0) return;
    const counts = this.counts;
    const clients = this.clients;
    this.counts = new Map();
    this.clients = new Map();

    const hour = utcHour(now);
    try {
      const pipeline = (await redis()).getClient().pipeline();
      for (const [key, count] of counts) pipeline.hincrby(`${REQ_KEY}${hour}`, key, count);
      pipeline.expire(`${REQ_KEY}${hour}`, KEY_TTL_SECONDS);

      const byClass = new Map<CallerClass, { members: string[]; peak: number }>();
      for (const [key, count] of clients) {
        const cut = key.indexOf('\t');
        const callerClass = key.slice(0, cut) as CallerClass;
        let entry = byClass.get(callerClass);
        if (!entry) {
          entry = { members: [], peak: 0 };
          byClass.set(callerClass, entry);
        }
        entry.members.push(key.slice(cut + 1));
        if (count > entry.peak) entry.peak = count;
      }
      for (const [callerClass, entry] of byClass) {
        const clientsKey = `${CLIENTS_KEY}${hour}:${callerClass}`;
        for (let i = 0; i < entry.members.length; i += 500) pipeline.pfadd(clientsKey, ...entry.members.slice(i, i + 500));
        pipeline.expire(clientsKey, KEY_TTL_SECONDS);
        // GT: the score only ever goes up, whatever the instance that writes it.
        pipeline.zadd(`${PEAK_KEY}${hour}`, 'GT', entry.peak, callerClass);
      }
      pipeline.expire(`${PEAK_KEY}${hour}`, KEY_TTL_SECONDS);
      await pipeline.exec();
    } catch (error) {
      // The minute is lost, not retried: a count must never pile up in memory behind a Redis outage.
      logDeduplicator.warn('Caller meter: the last minute could not be written', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** What was counted over the last `hours` hours (the current one included), across instances. Null when Redis cannot say. */
  async summary(hours = 24, topRoutes = 100, now: number = Date.now()): Promise<CallerSummary | null> {
    try {
      const client = (await redis()).getClient();
      const names = Array.from({ length: hours }, (_, i) => utcHour(now - i * 3_600_000));
      const pipeline = client.pipeline();
      for (const hour of names) {
        pipeline.hgetall(`${REQ_KEY}${hour}`);
        pipeline.zrange(`${PEAK_KEY}${hour}`, 0, -1, 'WITHSCORES');
        for (const callerClass of CALLER_CLASSES) pipeline.pfcount(`${CLIENTS_KEY}${hour}:${callerClass}`);
      }
      const results = await pipeline.exec();
      if (!results) return null;
      const perHour = 2 + CALLER_CLASSES.length;

      const routes = new Map<string, { total: number; byClass: Partial<Record<CallerClass, number>> }>();
      const out: CallerHour[] = names.map((hour, index) => {
        const base = index * perHour;
        const requests = zeros();
        const counted = (results[base]?.[1] as Record<string, string> | null) ?? {};
        for (const [key, raw] of Object.entries(counted)) {
          const cut = key.indexOf('\t');
          const callerClass = key.slice(0, cut) as CallerClass;
          const count = Number(raw);
          if (cut < 0 || !(callerClass in requests) || !Number.isFinite(count)) continue;
          requests[callerClass] += count;
          const route = key.slice(cut + 1);
          const entry = routes.get(route) ?? { total: 0, byClass: {} };
          entry.total += count;
          entry.byClass[callerClass] = (entry.byClass[callerClass] ?? 0) + count;
          routes.set(route, entry);
        }

        const peakPerMinute = zeros();
        const peaks = (results[base + 1]?.[1] as string[] | null) ?? [];
        for (let i = 0; i + 1 < peaks.length; i += 2) {
          const callerClass = peaks[i] as CallerClass;
          if (callerClass in peakPerMinute) peakPerMinute[callerClass] = Number(peaks[i + 1]) || 0;
        }

        const clients = zeros();
        CALLER_CLASSES.forEach((callerClass, i) => {
          clients[callerClass] = Number(results[base + 2 + i]?.[1]) || 0;
        });
        return { hour, requests, clients, peakPerMinute };
      });

      return {
        hours: out,
        routes: [...routes.entries()]
          .map(([route, entry]) => ({ route, ...entry }))
          .sort((a, b) => b.total - a.total)
          .slice(0, topRoutes),
      };
    } catch (error) {
      logDeduplicator.warn('Caller meter: the counts could not be read', {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  /** Test helper: forget what is held and stop the timer. */
  reset(): void {
    this.counts.clear();
    this.clients.clear();
    this.routes.clear();
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

export const callerMeter = new CallerMeter();
