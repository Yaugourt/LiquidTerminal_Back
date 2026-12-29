import { SPOT_BOOK_HOURLY_LOCK } from '../../../constants/hourly-records';
import { SPOT_BOOKS_KEY } from '../../../constants/spot';
import { spotBooksCopySchema, type SpotBooksCopy } from '../../../contracts/spot/copies';
import { redisService } from '../../../core/redis.service';
import { SpotBookHourlyRepository, type SpotBookHour } from '../../../repositories/prisma/spot-book-hourly.repository';
import { HourlyRecorder } from '../../hourly/hourly.recorder';
import { hourStartOf } from '../../perps/perps.market-hourly';
import { spotBookFigures } from './spot.book';
import { parseCopy } from './spot.copy.reader';
import { spotBookHourlyEnabled } from './spot.switches';

/** The rows of one hour: the books read in it that have a best bid under a best ask. Pure. */
export function spotBookHours(copy: SpotBooksCopy, hourMs: number): SpotBookHour[] {
  return Object.entries(copy.books).flatMap(([coin, book]) => {
    const figures = hourStartOf(book.readAt) === hourMs ? spotBookFigures(book) : null;
    if (!figures || figures.spreadBp === null || figures.depthUsd === null) return [];
    const { spreadBp, depthUsd, depthAtLeast, buyBp, sellBp } = figures;
    return [{ coin, hourMs, midPx: (book.bids[0][0] + book.asks[0][0]) / 2, quoteUsd: book.quoteUsd, spreadBp, depthUsd, depthAtLeast, buyBp, sellBp, sampledAt: book.readAt }];
  });
}

/** What the books of the 30 most traded pairs gave, hour by hour, from the copy `SpotBooksService` keeps. */
export const spotBookHourly = (): HourlyRecorder<SpotBookHour> => {
  const repository = new SpotBookHourlyRepository();
  return new HourlyRecorder({
    name: 'Spot books by hour',
    lockKey: SPOT_BOOK_HOURLY_LOCK,
    enabled: spotBookHourlyEnabled,
    rows: async (hourMs) => {
      const copy = parseCopy(await redisService.get(SPOT_BOOKS_KEY), spotBooksCopySchema);
      return copy ? spotBookHours(copy, hourMs) : [];
    },
    save: (rows) => repository.save(rows),
    deleteBefore: (hourMs) => repository.deleteBefore(hourMs),
  });
};
