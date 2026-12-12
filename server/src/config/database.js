import pg from 'pg';
import { env } from './env.js';

const { Pool } = pg;

export const pool = new Pool({
  ...(env.databaseUrl ? { connectionString: env.databaseUrl } : {}),
  max: 12,
  connectionTimeoutMillis: 5000,
  idleTimeoutMillis: 30000,
  application_name: 'mymango-orchard-api',
});

pool.on('error', (error) => {
  console.error('Unexpected PostgreSQL pool error:', error.message);
});

export async function checkDatabase() {
  await pool.query('SELECT 1');
  return true;
}
