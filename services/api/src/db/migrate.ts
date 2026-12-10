import { applyMigrations } from './migrations.js';

/** `npm run migrate`: apply services/api/migrations to DATABASE_URL (see migrations.ts). */
async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is required');
  await applyMigrations(url);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
