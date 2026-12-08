import type { Request, Response } from 'express';

/**
 * Sends a serialized answer with its ETag; a client that already holds this ETag gets a 304 and no body.
 * `no-cache` makes browsers ask again each time, which is cheap with the ETag.
 */
export function sendWithEtag(req: Request, res: Response, answer: { etag: string; json: string }): void {
  res.setHeader('ETag', answer.etag);
  res.setHeader('Cache-Control', 'no-cache');
  if (req.fresh) {
    res.status(304).end();
    return;
  }
  res.status(200).type('application/json').send(answer.json);
}
