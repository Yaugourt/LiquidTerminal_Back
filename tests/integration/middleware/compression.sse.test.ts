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

describe('compressionMiddleware', () => {
  it('streams SSE uncompressed, one event at a time', async () => {
    const result = await probe(buildApp(compressionMiddleware), '/sse');
    expect(result.contentEncoding).toBeUndefined();
    // The client reads while the stream is still being written.
    expect(result.writtenAtFirstChunk).toBeLessThan(EVENTS);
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
