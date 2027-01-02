# Conventions (Next.js + Prisma)

- Follow the target repository's existing style, directory structure, and lint configuration.
- Add dependencies only when the spec requires them. If you add one, commit `package-lock.json` together with it.
- Do not delete or disable existing tests to make the tests pass.
- If you change the schema, also create a migration with `npx prisma migrate dev --name <name>`. Do not rewrite existing migrations that have already been applied.
- The same goes for migrations you created: once one has been applied (including by an earlier test run by the CLI), do not edit or delete it. To fix it, add a new migration.
- If `prisma migrate dev` fails because it cannot ask for confirmation (a non-interactive error), create the migration with the steps below. This happens with changes that can lose data, such as adding a unique constraint or dropping a column.
  1. Apply the pending migrations with `npx prisma migrate deploy`.
  2. Create `prisma/migrations/<timestamp>_<name>/`. The timestamp has the format of `date -u +%Y%m%d%H%M%S` and must be later than those of the existing migrations.
  3. Write the SQL for the difference from the current DB with `npx prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script --output <the directory you created>/migration.sql`, and check its contents.
  4. Do not apply it yourself. It can fail because of rows left in the DB. The tests run by the CLI apply it from scratch to an empty DB.
- Do not commit the generated Prisma client unless the repository tracks it.
- The DB is emptied every time the CLI runs the tests. Do not use `prisma migrate reset`.
