# Conventions (CakePHP + PostgreSQL)

- Follow the target repository's existing style, directory structure, and coding standard configuration.
- Add dependencies only when the spec requires them. If you add one, commit `composer.lock` together with it.
- Do not delete or disable existing tests to make the tests pass.
- Make schema changes with migrations in `config/Migrations`. Do not rewrite existing migrations that have already been applied.
- The DB is emptied every time the CLI runs the tests. The `Migrator` in `tests/bootstrap.php` creates the tables.
- Do not commit `config/app_local.php`.
