/** Holds the import lock until it is killed: a run on another machine, for lock.test.ts. Prints "held" or "busy". */
import { ImportLock } from '../src/lock.ts';
import { silentLogger } from '../src/log.ts';

const lock = await ImportLock.take(process.env.DATABASE_URL ?? '', silentLogger, { name: process.argv[2] ?? '' });
process.stdout.write(lock ? 'held\n' : 'busy\n');
if (lock) setInterval(() => undefined, 1000);
