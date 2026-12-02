/** Creates (or resets) the first Super Admin. Usage: ADMIN_EMAIL=... ADMIN_NAME=... ADMIN_PASSWORD=... npm run admin:create */
import { pool, one } from '../src/db/pool.js';
import { hashPassword } from '../src/lib/crypto.js';

async function main() {
  const email = process.env.ADMIN_EMAIL?.trim().toLowerCase(), name = process.env.ADMIN_NAME?.trim() || 'Super Admin', pw = process.env.ADMIN_PASSWORD;
  if (!email || !pw) throw new Error('Set ADMIN_EMAIL and ADMIN_PASSWORD (min 10 chars, letters + digits).');
  if (pw.length < 10 || !/[A-Za-z]/.test(pw) || !/\d/.test(pw)) throw new Error('ADMIN_PASSWORD must be at least 10 characters and include a letter and a number.');
  const role = await one("SELECT id FROM admin_roles WHERE name='super_admin'");
  if (!role) throw new Error('Run migrations first (npm run migrate).');
  const hash = await hashPassword(pw);
  const ex = await one('SELECT id FROM admins WHERE lower(email)=$1 AND deleted_at IS NULL', [email]);
  if (ex) { await pool.query(`UPDATE admins SET password_hash=$2, role_id=$3, status='active', must_change_password=false, failed_logins=0, locked_until=NULL WHERE id=$1`, [ex.id, hash, role.id]); console.log(`Updated Super Admin ${email}`); }
  else { await pool.query('INSERT INTO admins (name,email,password_hash,role_id) VALUES ($1,$2,$3,$4)', [name, email, hash, role.id]); console.log(`Created Super Admin ${email}`); }
  await pool.end();
}
main().catch((e) => { console.error(e.message); process.exit(1); });
