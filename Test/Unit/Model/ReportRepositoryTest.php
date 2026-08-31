<?php
/**
 * Copyright © Mage-OS. All rights reserved.
 * See LICENSE.txt / LICENSE_AFL.txt for license details.
 */
declare(strict_types=1);

namespace MageOS\ProfilerAdminUi\Test\Unit\Model;

use Magento\Framework\App\Filesystem\DirectoryList;
use Magento\Framework\Filesystem;
use Magento\Framework\Filesystem\Directory\ReadInterface;
use Magento\Framework\Filesystem\Directory\WriteInterface;
use Magento\Framework\Serialize\Serializer\Json as JsonSerializer;
use MageOS\ProfilerAdminUi\Model\ReportRepository;
use PHPUnit\Framework\Attributes\DataProvider;
use PHPUnit\Framework\MockObject\MockObject;
use PHPUnit\Framework\TestCase;

class ReportRepositoryTest extends TestCase
{
    /**
     * @var Filesystem&MockObject
     */
    private $filesystem;

    /**
     * @var ReportRepository
     */
    private $repository;

    protected function setUp(): void
    {
        $this->filesystem = $this->createMock(Filesystem::class);
        $this->repository = new ReportRepository($this->filesystem, new JsonSerializer());
    }

    public function testGetListReturnsEmptyArrayWhenIndexIsMissing(): void
    {
        $this->filesystem->method('getDirectoryRead')
            ->with(DirectoryList::VAR_DIR)
            ->willReturn($this->readDirectory(['log/profiler/index.jsonl' => null]));

        $this->assertSame([], $this->repository->getList());
    }

    public function testGetListReturnsNewestRunFirst(): void
    {
        $index = implode("\n", [
            '{"file":"run-1.json","ts":"2026-08-30T10:00:00+00:00"}',
            '{"file":"run-2.json","ts":"2026-08-30T11:00:00+00:00"}',
        ]);
        $this->filesystem->method('getDirectoryRead')
            ->willReturn($this->readDirectory(['log/profiler/index.jsonl' => $index]));

        $runs = $this->repository->getList();

        $this->assertCount(2, $runs);
        $this->assertSame('run-2.json', $runs[0]['file']);
        $this->assertSame('run-1.json', $runs[1]['file']);
    }

    /**
     * A half-written index line must not take the whole picker down with it.
     */
    public function testGetListSkipsBlankAndUnparsableLines(): void
    {
        $index = "\n{\"file\":\"run-1.json\"}\nnot json at all\n   \n{\"file\":\"run-2.json\"}\n";
        $this->filesystem->method('getDirectoryRead')
            ->willReturn($this->readDirectory(['log/profiler/index.jsonl' => $index]));

        $this->assertCount(2, $this->repository->getList());
    }

    /**
     * An entry with no `file` key names no report, so it cannot appear in the picker.
     */
    public function testGetListSkipsEntriesWithoutAFileName(): void
    {
        $index = '{"ts":"2026-08-30T10:00:00+00:00"}' . "\n" . '{"file":"run-1.json"}';
        $this->filesystem->method('getDirectoryRead')
            ->willReturn($this->readDirectory(['log/profiler/index.jsonl' => $index]));

        $runs = $this->repository->getList();

        $this->assertCount(1, $runs);
        $this->assertSame('run-1.json', $runs[0]['file']);
    }

    public function testGetReturnsTheDecodedReport(): void
    {
        $this->filesystem->method('getDirectoryRead')->willReturn($this->readDirectory([
            'log/profiler/index.jsonl' => '{"file":"run-1.json"}',
            'log/profiler/run-1.json'  => '{"rows":[{"id":"magento"}]}',
        ]));

        $report = $this->repository->get('run-1.json');

        $this->assertIsArray($report);
        $this->assertSame('magento', $report['rows'][0]['id']);
    }

    /**
     * The guard that matters: the file name reaches this class straight off the query string.
     *
     * Attribute rather than an @dataProvider annotation: PHPUnit 12 no longer reads metadata from
     * doc-comments, and Magento's own unit suite runs on it.
     */
    #[DataProvider('traversalProvider')]
    public function testGetRefusesAnythingTheIndexDoesNotName(string $requested): void
    {
        $this->filesystem->method('getDirectoryRead')->willReturn($this->readDirectory([
            'log/profiler/index.jsonl' => '{"file":"run-1.json"}',
            'log/profiler/run-1.json'  => '{"rows":[]}',
        ]));

        $this->assertNull($this->repository->get($requested));
    }

    /**
     * @return array<string, array{0: string}>
     */
    public static function traversalProvider(): array
    {
        return [
            'parent traversal'   => ['../../app/etc/env.php'],
            'absolute path'      => ['/etc/passwd'],
            'unknown file'       => ['run-9.json'],
            'empty'              => [''],
            'whitespace only'    => ['   '],
        ];
    }

    /**
     * basename() must not be able to smuggle a known name in from another directory.
     */
    public function testGetStripsTheDirectoryComponentBeforeMatching(): void
    {
        $read = $this->readDirectory([
            'log/profiler/index.jsonl' => '{"file":"run-1.json"}',
            'log/profiler/run-1.json'  => '{"rows":[]}',
        ]);
        $this->filesystem->method('getDirectoryRead')->willReturn($read);

        /* Resolves to the basename `run-1.json`, which the index knows, and is read from
           log/profiler/ - never from the attacker's directory. */
        $this->assertSame([], $this->repository->get('../../../tmp/run-1.json')['rows']);
    }

    public function testGetReturnsNullWhenTheIndexedFileIsGone(): void
    {
        $this->filesystem->method('getDirectoryRead')->willReturn($this->readDirectory([
            'log/profiler/index.jsonl' => '{"file":"run-1.json"}',
            'log/profiler/run-1.json'  => null,
        ]));

        $this->assertNull($this->repository->get('run-1.json'));
    }

    public function testClearDeletesEveryReportAndTheIndex(): void
    {
        $write = $this->createMock(WriteInterface::class);
        $write->method('isExist')->willReturn(true);
        $write->method('isFile')->willReturn(true);
        $write->method('search')
            ->with('log/profiler/*.json')
            ->willReturn(['log/profiler/run-1.json', 'log/profiler/run-2.json']);

        $deleted = [];
        $write->method('delete')->willReturnCallback(
            static function (string $path) use (&$deleted): bool {
                $deleted[] = $path;
                return true;
            }
        );

        $this->filesystem->method('getDirectoryWrite')
            ->with(DirectoryList::VAR_DIR)
            ->willReturn($write);

        $this->assertSame(2, $this->repository->clear());
        $this->assertContains('log/profiler/index.jsonl', $deleted);
    }

    public function testClearIsANoOpWhenTheDirectoryDoesNotExist(): void
    {
        $write = $this->createMock(WriteInterface::class);
        $write->method('isExist')->willReturn(false);
        $write->expects($this->never())->method('delete');

        $this->filesystem->method('getDirectoryWrite')->willReturn($write);

        $this->assertSame(0, $this->repository->clear());
    }

    /**
     * A read directory whose contents are fixed up front. A null value means "not there".
     *
     * @param array<string, string|null> $files
     * @return ReadInterface&MockObject
     */
    private function readDirectory(array $files)
    {
        $read = $this->createMock(ReadInterface::class);
        $read->method('isExist')->willReturnCallback(
            static fn (string $path): bool => ($files[$path] ?? null) !== null
        );
        $read->method('isFile')->willReturnCallback(
            static fn (string $path): bool => ($files[$path] ?? null) !== null
        );
        $read->method('readFile')->willReturnCallback(
            static fn (string $path): string => (string)($files[$path] ?? '')
        );

        return $read;
    }
}
