/**
 * The arguments of `npm run liquidations:reread` are validated strictly: a typo must stop the
 * script before it reads the provider (every page costs credits).
 */
import { LiquidationRereadRefusedError } from '../../../src/errors/liquidationReread.errors';
import {
  REREAD_MAX_WINDOW_MS,
  estimateCallCredits,
  parseRereadArguments,
} from '../../../src/utils/liquidation-reread';

const FROM = '2026-12-08T02:00:00Z';
const TO = '2026-12-08T09:00:00Z';

function refusal(argv: string[]): string {
  try {
    parseRereadArguments(argv);
  } catch (error) {
    expect(error).toBeInstanceOf(LiquidationRereadRefusedError);
    return (error as LiquidationRereadRefusedError).code;
  }
  throw new Error(`not refused: ${argv.join(' ')}`);
}

describe('parseRereadArguments', () => {
  it('reads two instants and defaults to a dry run', () => {
    const args = parseRereadArguments([`--from=${FROM}`, `--to=${TO}`]);
    expect(args.from.toISOString()).toBe('2026-12-08T02:00:00.000Z');
    expect(args.to.toISOString()).toBe('2026-12-08T09:00:00.000Z');
    expect(args.apply).toBe(false);
  });

  it('turns apply on with the bare flag, in any position', () => {
    expect(parseRereadArguments(['--apply', `--from=${FROM}`, `--to=${TO}`]).apply).toBe(true);
    expect(parseRereadArguments([`--to=${TO}`, `--from=${FROM}`, '--apply']).apply).toBe(true);
  });

  it('accepts a value after a space, and milliseconds', () => {
    const args = parseRereadArguments(['--from', '2026-12-08T02:00:00.123Z', '--to', TO]);
    expect(args.from.getTime()).toBe(Date.parse('2026-12-08T02:00:00.123Z'));
  });

  it('accepts a window of exactly 7 days and refuses one millisecond more', () => {
    expect(() => parseRereadArguments(['--from=2026-12-01T00:00:00Z', '--to=2026-12-08T00:00:00Z'])).not.toThrow();
    expect(REREAD_MAX_WINDOW_MS).toBe(7 * 24 * 3600 * 1000);
    expect(refusal(['--from=2026-12-01T00:00:00Z', '--to=2026-12-08T00:00:00.001Z'])).toBe('WINDOW_TOO_LONG');
  });

  it('refuses an empty or reversed window', () => {
    expect(refusal([`--from=${TO}`, `--to=${FROM}`])).toBe('INVALID_WINDOW');
    expect(refusal([`--from=${FROM}`, `--to=${FROM}`])).toBe('INVALID_WINDOW');
  });

  it('refuses a missing instant', () => {
    expect(refusal([`--from=${FROM}`])).toBe('INVALID_ARGUMENT');
    expect(refusal([`--to=${TO}`, '--apply'])).toBe('INVALID_ARGUMENT');
    expect(refusal([])).toBe('INVALID_ARGUMENT');
    expect(refusal([`--from=${FROM}`, '--to'])).toBe('INVALID_ARGUMENT');
    expect(refusal([`--from=${FROM}`, '--to', '--apply'])).toBe('INVALID_ARGUMENT');
  });

  it('refuses anything that is not an ISO instant in UTC with a Z', () => {
    for (const bad of [
      '2026-12-08',
      '2026-12-08T02:00:00',
      '2026-12-08T02:00:00+00:00',
      '2026-12-08T04:00:00+02:00',
      '2026-12-08 02:00:00Z',
      '2026-12-08T02:00Z',
      '2026-12-08T02:00:00.1234Z',
      '1796700482855',
      'yesterday',
      '',
    ]) {
      expect(refusal([`--from=${bad}`, `--to=${TO}`])).toBe('INVALID_ARGUMENT');
    }
  });

  it('refuses a date that does not exist instead of rolling it over', () => {
    expect(refusal(['--from=2026-02-30T00:00:00Z', `--to=${TO}`])).toBe('INVALID_ARGUMENT');
    expect(refusal([`--from=${FROM}`, '--to=2026-12-08T25:00:00Z'])).toBe('INVALID_ARGUMENT');
    expect(refusal([`--from=${FROM}`, '--to=2026-13-01T00:00:00Z'])).toBe('INVALID_ARGUMENT');
  });

  it('refuses an unknown, repeated or valued flag', () => {
    expect(refusal([`--from=${FROM}`, `--to=${TO}`, '--dry-run'])).toBe('INVALID_ARGUMENT');
    expect(refusal([`--from=${FROM}`, `--to=${TO}`, 'extra'])).toBe('INVALID_ARGUMENT');
    expect(refusal([`--from=${FROM}`, `--from=${FROM}`, `--to=${TO}`])).toBe('INVALID_ARGUMENT');
    expect(refusal([`--from=${FROM}`, `--to=${TO}`, '--apply', '--apply'])).toBe('INVALID_ARGUMENT');
    expect(refusal([`--from=${FROM}`, `--to=${TO}`, '--apply=true'])).toBe('INVALID_ARGUMENT');
    expect(refusal([`--from=${FROM}`, `--to=${TO}`, '--days=3'])).toBe('INVALID_ARGUMENT');
  });
});

describe('estimateCallCredits', () => {
  it('is the repo rule, 2 + ceil(rows / 10)', () => {
    expect(estimateCallCredits(0)).toBe(2);
    expect(estimateCallCredits(1)).toBe(3);
    expect(estimateCallCredits(10)).toBe(3);
    expect(estimateCallCredits(11)).toBe(4);
    expect(estimateCallCredits(1000)).toBe(102);
  });
});
