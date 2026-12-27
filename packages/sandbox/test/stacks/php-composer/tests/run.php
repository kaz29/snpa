<?php

require __DIR__ . '/../vendor/autoload.php';

$log = new Sample\Memory();
$log->info('hello');
if ($log->lines !== ['info: hello']) {
    fwrite(STDERR, "依存パッケージを使えない\n");
    exit(1);
}
