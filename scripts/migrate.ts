import { migrate } from '../src/db/migrate.js';
import { pool } from '../src/db/pool.js';
migrate().then((r) => { console.log(r.length ? `Applied: ${r.join(', ')}` : 'Database is up to date'); return pool.end(); }).catch((e) => { console.error(e); process.exit(1); });
