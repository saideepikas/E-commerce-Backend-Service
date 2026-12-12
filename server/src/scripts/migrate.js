import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { pool } from '../config/database.js';

const directory = dirname(fileURLToPath(import.meta.url));
const migrationsDirectory = join(directory, '../../migrations');

export async function runMigrations(databasePool = pool) {
  await databasePool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  const files = (await readdir(migrationsDirectory)).filter((file) => file.endsWith('.sql')).sort();
  for (const file of files) {
    const alreadyApplied = await databasePool.query(
      'SELECT 1 FROM schema_migrations WHERE name = $1',
      [file],
    );
    if (alreadyApplied.rowCount) continue;

    const sql = await readFile(join(migrationsDirectory, file), 'utf8');
    const client = await databasePool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
      await client.query('COMMIT');
      console.log(`Applied migration ${file}`);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runMigrations()
    .then(() => console.log('Database migrations are current.'))
    .catch((error) => {
      console.error('Database migration failed:', error.message);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}
