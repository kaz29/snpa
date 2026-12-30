<?php

declare(strict_types=1);

use Cake\Cache\Engine\ArrayEngine;
use Cake\Cache\Engine\FileEngine;
use Cake\Database\Connection;
use Cake\Database\Driver\Mysql;

// cakephp/app のひな形と同じ値にする。MySQL 向けの encoding や cacheMetadata も、url に無ければそのまま効く
$datasource = [
    'className' => Connection::class,
    'driver' => Mysql::class,
    'persistent' => false,
    'timezone' => 'UTC',
    'encoding' => 'utf8mb4',
    'flags' => [],
    'cacheMetadata' => true,
    'log' => false,
    'quoteIdentifiers' => false,
];

return [
    'debug' => true,
    'App' => [
        'namespace' => 'App',
        'encoding' => 'UTF-8',
        'defaultLocale' => 'en_US',
        'defaultTimezone' => 'UTC',
        'paths' => [
            'plugins' => [ROOT . DS . 'plugins' . DS],
            'templates' => [ROOT . DS . 'templates' . DS],
            'locales' => [RESOURCES . 'locales' . DS],
        ],
    ],
    'Cache' => [
        'default' => ['className' => ArrayEngine::class],
        '_cake_translations_' => ['className' => ArrayEngine::class],
        // ひな形と同じく、テーブル定義はファイルに残る（debug のときは 1 分）
        '_cake_model_' => [
            'className' => FileEngine::class,
            'prefix' => 'myapp_cake_model_',
            'path' => CACHE . 'models' . DS,
            'serialize' => true,
            'duration' => '+1 minute',
        ],
    ],
    'Datasources' => [
        'default' => $datasource,
        'test' => $datasource,
    ],
];
