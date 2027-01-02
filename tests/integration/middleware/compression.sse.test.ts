/**
 * SSE must reach the client event by event even though the app compresses
 * responses: the plain `compression()` it used to mount held a stream written
 * without `res.flush()` until the response ended.
 */
import express, { RequestHandler } from 'express';
import http from 'http';
import { AddressInfo } from 'net';
import compression from 'compression';
import { compressionMiddleware } from '../../../src/middleware/compression.middleware';

const EVENTS = 4;
const EVENT_INTERVAL_MS = 100;

/** Events the running `/sse` has written. */
let written = 0;
/** Writes the next event of the running `/sse-in-turn`, or ends it. */
let sendNext: () => void = () => undefined;
/** How long an event of `/sse-in-turn` may take before it counts as held. */
const HELD_AFTER_MS = 1_000;

function buildApp(middleware: RequestHandler): express.Express {
  const app = express();
  app.use(middleware);
  app.get('/sse', (_req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.flushHeaders();
    written = 0;
    const timer = setInterval(() => {
      res.write(`data: ${JSON.stringify({ sent: written, pad: 'x'.repeat(200) })}\n\n`);
      written += 1;
      if (written === EVENTS) {
        clearInterval(timer);
        res.end();
      }
    }, EVENT_INTERVAL_MS);
  });
  // Each event waits for the client to have the one before: an event held back stops the stream, whatever the clock does.
  app.get('/sse-in-turn', (_req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.flushHeaders();
    sendNext = () => {
      if (written === EVENTS) return void res.end();
      written += 1;
      res.write(`data: ${JSON.stringify({ sent: written, pad: 'x'.repeat(200) })}\n\n`);
    };
    written = 0;
    sendNext();
  });
  app.get('/json', (_req, res) => {
    res.json({ rows: Array.from({ length: 500 }, (_, i) => ({ i, name: `row-${i}` })) });
  });
  return app;
}

interface Probe {
  /** Events written when the client got its first bytes. */
  writtenAtFirstChunk: number;
  contentEncoding: string | undefined;
}

function probe(app: express.Express, path: string): Promise<Probe> {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, () => {
      const { port } = server.address() as AddressInfo;
      let writtenAtFirstChunk = -1;
      const req = http.get(
        { host: '127.0.0.1', port, path, headers: { 'Accept-Encoding': 'gzip, deflate, br' } },
        (res) => {
          res.on('data', () => {
            if (writtenAtFirstChunk < 0) writtenAtFirstChunk = written;
          });
          res.on('end', () => {
            server.close();
            resolve({
              writtenAtFirstChunk,
              contentEncoding: res.headers['content-encoding'],
            });
          });
        }
      );
      req.on('error', (error) => {
        server.close();
        reject(error);
      });
    });
  });
}

/** The events `/sse-in-turn` had written each time the client got one; short of `EVENTS` when one was held back. */
function readInTurn(app: express.Express): Promise<{ writtenAtEvent: number[]; contentEncoding: string | undefined }> {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, () => {
      const writtenAtEvent: number[] = [];
      const req = http.get({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, path: '/sse-in-turn', headers: { 'Accept-Encoding': 'gzip, deflate, br' } }, (res) => {
        const done = () => {
          clearTimeout(held);
          res.destroy();
          server.close();
          resolve({ writtenAtEvent, contentEncoding: res.headers['content-encoding'] });
        };
        let held = setTimeout(done, HELD_AFTER_MS);
        let text = '';
        res.on('data', (chunk: Buffer) => {
          text += chunk.toString();
          for (const events = text.split('\n\n').length - 1; writtenAtEvent.length < events; ) {
            writtenAtEvent.push(written);
            clearTimeout(held);
            held = setTimeout(done, HELD_AFTER_MS);
            sendNext();
          }
        });
        res.on('end', done);
      });
      req.on('error', reject);
    });
  });
}

/** Keeps the last event back until the next one: all but one of them still arrive while the stream is open. */
const holdsOne: RequestHandler = (_req, res, next) => {
  const write = res.write.bind(res) as (chunk: unknown) => boolean;
  const end = res.end.bind(res) as () => typeof res;
  let kept: unknown = null;
  res.write = ((chunk: unknown) => {
    const sent = kept === null || write(kept);
    kept = chunk;
    return sent;
  }) as typeof res.write;
  res.end = (() => {
    if (kept !== null) write(kept);
    return end();
  }) as typeof res.end;
  next();
};

describe('compressionMiddleware', () => {
  it('streams SSE uncompressed, one event at a time', async () => {
    const result = await readInTurn(buildApp(compressionMiddleware));
    expect(result.contentEncoding).toBeUndefined();
    // Each event reaches the client before the next one is written.
    expect(result.writtenAtEvent).toEqual(Array.from({ length: EVENTS }, (_, i) => i + 1));
  });

  it('would see a middleware that holds a single event back', async () => {
    expect((await readInTurn(buildApp(holdsOne))).writtenAtEvent).toEqual([]);
    // What the first bytes alone could not tell.
    expect((await probe(buildApp(holdsOne), '/sse')).writtenAtFirstChunk).toBeLessThan(EVENTS);
  });

  it('still compresses regular JSON responses', async () => {
    const result = await probe(buildApp(compressionMiddleware), '/json');
    expect(['br', 'gzip']).toContain(result.contentEncoding);
  });

  it('documents the bug it fixes: plain compression() holds SSE until the end', async () => {
    const result = await probe(buildApp(compression()), '/sse');
    expect(result.contentEncoding).toBeDefined();
    expect(result.writtenAtFirstChunk).toBe(EVENTS);
  });
});
