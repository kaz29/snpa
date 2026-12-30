# CakePHP 5 と PostgreSQL 用のサンプル。使い方は docs/container.md の「PHP の版と拡張」
FROM php:8.4-cli-bookworm
RUN apt-get update \
    && apt-get install -y --no-install-recommends git unzip libicu-dev libpq-dev \
    && rm -rf /var/lib/apt/lists/*
RUN docker-php-ext-install intl pdo_pgsql
COPY --from=composer:2 /usr/bin/composer /usr/local/bin/composer
