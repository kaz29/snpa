<?php

declare(strict_types=1);

namespace App\Console;

use Composer\Script\Event;

class Installer
{
    public static function postInstall(Event $event): void
    {
        $config = dirname(__DIR__, 2) . '/config';
        if (!file_exists($config . '/app_local.php')) {
            copy($config . '/app_local.example.php', $config . '/app_local.php');
            $event->getIO()->write('Created `config/app_local.php` file');
        }
    }
}
