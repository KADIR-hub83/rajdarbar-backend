import { pool } from '../src/db/pool.js';

async function main() {
  console.log('\n===== DATABASE CONNECTION CHECK =====');
  const dbInfo = await pool.query(`
    SELECT current_database() AS database_name,
           current_schema() AS schema_name
  `);
  console.table(dbInfo.rows);

  console.log('\n===== ALL TABLES =====');
  const tables = await pool.query(`
    SELECT table_schema, table_name
    FROM information_schema.tables
    WHERE table_type = 'BASE TABLE'
      AND table_schema NOT IN ('pg_catalog', 'information_schema')
    ORDER BY table_schema, table_name
  `);
  console.table(tables.rows);

  console.log('\n===== MARKET/GAME RELATED TABLES =====');
  const candidates = tables.rows.filter((t: any) =>
    /game|market|result|chart|matka|category|round/i.test(t.table_name)
  );

  for (const t of candidates) {
    const fullName =
      `"${String(t.table_schema).replace(/"/g, '""')}"` +
      `."${String(t.table_name).replace(/"/g, '""')}"`;

    const count = await pool.query(
      `SELECT COUNT(*)::bigint AS total FROM ${fullName}`
    );

    console.log(
      `${t.table_schema}.${t.table_name} => ${count.rows[0].total} records`
    );
  }

  console.log('\n===== RELEVANT COLUMNS =====');
  const columns = await pool.query(`
    SELECT table_schema, table_name, column_name, data_type
    FROM information_schema.columns
    WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
      AND (
        table_name ILIKE '%game%'
        OR table_name ILIKE '%market%'
        OR table_name ILIKE '%result%'
        OR table_name ILIKE '%chart%'
        OR table_name ILIKE '%matka%'
        OR column_name ILIKE '%game%'
        OR column_name ILIKE '%market%'
      )
    ORDER BY table_schema, table_name, ordinal_position
  `);
  console.table(columns.rows);

  console.log('\n===== INVESTIGATION COMPLETE =====');
}

main()
  .catch((err) => {
    console.error('Database investigation failed:', err.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
