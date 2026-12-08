import { createHash } from 'crypto';
import type { SerializedAnswer } from '../perps/perps.markets';

/**
 * A DEXs-tab or DEX-page answer serialized once. The ETag is a hash of the figures, blocks and input times, NOT of
 * `updatedAt` and `seq`, which change with every rebuild of the market snapshot: a poll that finds the same figures
 * gets a 304 although the snapshot was rebuilt in between. The two rebuild-dependent numbers are put in front of the
 * hashed body.
 */
export function serializeHip3Answer(etagPrefix: string, answer: { updatedAt: number; seq: number | null }): SerializedAnswer {
  const { updatedAt, seq, ...figures } = answer;
  const body = JSON.stringify(figures);
  return {
    etag: `W/"${etagPrefix}-${createHash('sha1').update(body).digest('hex').slice(0, 16)}"`,
    json: `{"success":true,"data":{"updatedAt":${updatedAt},"seq":${seq === null ? 'null' : seq},${body.slice(1)}}`,
  };
}

/**
 * An answer serialized once whose figures carry their own time (`updatedAt` is when its view was computed): the ETag
 * is a hash of the whole body, so a poll that finds the same figures gets a 304.
 */
export function serializeHip3Figures(etagPrefix: string, answer: object): SerializedAnswer {
  const body = JSON.stringify(answer);
  return { etag: `W/"${etagPrefix}-${createHash('sha1').update(body).digest('hex').slice(0, 16)}"`, json: `{"success":true,"data":${body}}` };
}
