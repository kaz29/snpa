<?php

declare(strict_types=1);

use function Cake\Core\env;

return [
    'Datasources' => [
        'default' => [
            'url' => env('DATABASE_URL', 'sqlite://127.0.0.1/tmp/app.sqlite'),
        ],
        // cakephp/app のひな形と同じ。DATABASE_TEST_URL が無いと SQLite になる
        'test' => [
            'url' => env('DATABASE_TEST_URL', 'sqlite://127.0.0.1/tmp/tests.sqlite'),
        ],
    ],
];
