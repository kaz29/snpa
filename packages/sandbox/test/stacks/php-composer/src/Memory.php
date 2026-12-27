<?php

namespace Sample;

final class Memory extends \Psr\Log\AbstractLogger
{
    public array $lines = [];

    public function log($level, string|\Stringable $message, array $context = []): void
    {
        $this->lines[] = "$level: $message";
    }
}
