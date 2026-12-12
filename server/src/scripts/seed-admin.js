import bcrypt from 'bcrypt';
import { randomUUID } from 'node:crypto';
import { pool } from '../config/database.js';
import { env } from '../config/env.js';

const ADMIN_PASSWORD_COST = 12;

export async function seedAdmin(databasePool = pool, config = env) {
  const existing = await databasePool.query(
    'SELECT id, role FROM users WHERE lower(email) = lower($1)',
    [config.adminEmail],
  );
  if (existing.rowCount) {
    if (existing.rows[0].role !== 'admin') {
      throw new Error(
        'The allowlisted administrator email is already assigned to a non-admin user.',
      );
    }
    console.log('The allowlisted administrator is already provisioned; password was not changed.');
    return;
  }

  const passwordHash = await bcrypt.hash(config.adminInitialPassword, ADMIN_PASSWORD_COST);
  await databasePool.query(
    `INSERT INTO users (id, email, password_hash, role, email_verified_at, is_active)
     VALUES ($1, $2, $3, 'admin', now(), TRUE)`,
    [randomUUID(), config.adminEmail, passwordHash],
  );
  console.log(`Provisioned the single allowlisted administrator (${config.adminEmail}).`);
  if (config.adminInitialPassword === 'admin') {
    console.warn(
      'The local default password is active. Change it immediately after the first admin login.',
    );
  }
}

if (process.argv[1] && process.argv[1].endsWith('seed-admin.js')) {
  seedAdmin()
    .catch((error) => {
      console.error('Administrator provisioning failed:', error.message);
      process.exitCode = 1;
    })
    .finally(() => pool.end());
}
