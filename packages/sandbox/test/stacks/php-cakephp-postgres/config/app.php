<?php

declare(strict_types=1);

use Cake\Cache\Engine\ArrayEngine;
use Cake\Database\Connection;
use Cake\Database\Driver\Mysql;

// cakephp/app のひな形と同じく、接続先は app_local.php の url が上書きする
$datasource = [
    'className' => Connection::class,
    'driver' => Mysql::class,
    'persistent' => false,
    'timezone' => 'UTC',
    'cacheMetadata' => false,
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
        '_cake_model_' => ['className' => ArrayEngine::class],
    ],
    'Datasources' => [
        'default' => $datasource,
        'test' => $datasource,
    ],
];
