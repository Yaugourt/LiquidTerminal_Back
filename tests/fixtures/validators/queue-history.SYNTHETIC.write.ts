// Rewrite, with no database behind the address: HISTORICAL_DATABASE_URL=postgresql://x:x@127.0.0.1:1/x npx tsx tests/fixtures/validators/queue-history.SYNTHETIC.write.ts
import { writeFileSync } from 'fs';
import { join } from 'path';
import { FIXTURES } from './queue-history.SYNTHETIC';

async function write(): Promise<void> {
  for (const { file, make } of FIXTURES) writeFileSync(join(__dirname, file), `${await make()}\n`);
}
// The clients the service imports keep timers: end the process once the files are there.
void write().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  }
);
