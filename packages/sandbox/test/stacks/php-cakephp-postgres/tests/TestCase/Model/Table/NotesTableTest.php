<?php

declare(strict_types=1);

namespace App\Test\TestCase\Model\Table;

use Cake\Database\Driver\Postgres;
use Cake\TestSuite\TestCase;

class NotesTableTest extends TestCase
{
    public function testConnectsToPostgres(): void
    {
        $connection = $this->getTableLocator()->get('Notes')->getConnection();

        $this->assertSame('test', $connection->configName());
        $this->assertInstanceOf(Postgres::class, $connection->getDriver());
    }

    public function testSavesAndReadsNote(): void
    {
        $notes = $this->getTableLocator()->get('Notes');

        $saved = $notes->saveOrFail($notes->newEntity(['title' => 'hello']));

        $this->assertSame('hello', $notes->get($saved->get('id'))->get('title'));
    }
}
