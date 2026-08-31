<?php
/**
 * Copyright © Mage-OS. All rights reserved.
 * See LICENSE.txt / LICENSE_AFL.txt for license details.
 */
declare(strict_types=1);

namespace MageOS\ProfilerAdminUi\Model;

use Magento\Framework\App\Filesystem\DirectoryList;
use Magento\Framework\Exception\FileSystemException;
use Magento\Framework\Filesystem;
use Magento\Framework\Serialize\Serializer\Json as JsonSerializer;

/**
 * Reads the profiler reports written by MageOS_Profiler's `json` output.
 *
 * All access goes through Magento\Framework\Filesystem, whose Directory\Read runs PathValidator on
 * every call and refuses anything resolving outside the directory root. That is the backstop; the
 * deliberate guard is that a caller-supplied file name is basename()d and must appear in the index
 * before it is opened.
 */
class ReportRepository
{
    /**
     * Relative to var/. Mirrors MageOS\Profiler\Model\Profiler\ReportIndex::DEFAULT_DIRECTORY.
     */
    public const DIRECTORY = 'log/profiler';

    public const INDEX_FILE = 'index.jsonl';

    /**
     * @var Filesystem
     */
    private $filesystem;

    /**
     * @var JsonSerializer
     */
    private $serializer;

    /**
     * @param Filesystem $filesystem
     * @param JsonSerializer $serializer
     */
    public function __construct(Filesystem $filesystem, JsonSerializer $serializer)
    {
        $this->filesystem = $filesystem;
        $this->serializer = $serializer;
    }

    /**
     * Every recorded run, newest first. Read from the index so the picker does not open N reports.
     *
     * @return array<int, array<string, mixed>>
     */
    public function getList(): array
    {
        try {
            $directory = $this->filesystem->getDirectoryRead(DirectoryList::VAR_DIR);
            $path      = self::DIRECTORY . '/' . self::INDEX_FILE;

            if (!$directory->isExist($path) || !$directory->isFile($path)) {
                return [];
            }

            $contents = $directory->readFile($path);
        } catch (FileSystemException | \Throwable $e) {
            return [];
        }

        $runs = [];
        foreach (explode("\n", $contents) as $line) {
            $line = trim($line);
            if ($line === '') {
                continue;
            }

            try {
                $entry = $this->serializer->unserialize($line);
            } catch (\InvalidArgumentException $e) {
                continue;
            }

            if (is_array($entry) && !empty($entry['file'])) {
                $runs[] = $entry;
            }
        }

        return array_reverse($runs);
    }

    /**
     * One report, or null when the name is not a known run.
     *
     * @param string $fileName
     * @return array<string, mixed>|null
     */
    public function get(string $fileName): ?array
    {
        /* Deliberate: strips any directory component before the file is matched against the index. */
        //phpcs:ignore Magento2.Functions.DiscouragedFunction
        $fileName = basename(trim($fileName));
        if ($fileName === '' || !$this->isKnown($fileName)) {
            return null;
        }

        try {
            $directory = $this->filesystem->getDirectoryRead(DirectoryList::VAR_DIR);
            $path      = self::DIRECTORY . '/' . $fileName;

            if (!$directory->isExist($path) || !$directory->isFile($path)) {
                return null;
            }

            $report = $this->serializer->unserialize($directory->readFile($path));
        } catch (\Throwable $e) {
            return null;
        }

        return is_array($report) ? $report : null;
    }

    /**
     * Delete every report and the index.
     *
     * @return int Number of reports removed.
     */
    public function clear(): int
    {
        $removed = 0;

        try {
            $directory = $this->filesystem->getDirectoryWrite(DirectoryList::VAR_DIR);
            if (!$directory->isExist(self::DIRECTORY)) {
                return 0;
            }

            foreach ($directory->search(self::DIRECTORY . '/*.json') as $path) {
                if ($directory->isFile($path) && $directory->delete($path)) {
                    $removed++;
                }
            }

            $index = self::DIRECTORY . '/' . self::INDEX_FILE;
            if ($directory->isExist($index)) {
                $directory->delete($index);
            }
        } catch (\Throwable $e) {
            return $removed;
        }

        return $removed;
    }

    /**
     * Only files the index knows about may be opened.
     *
     * @param string $fileName
     * @return bool
     */
    private function isKnown(string $fileName): bool
    {
        foreach ($this->getList() as $run) {
            if (($run['file'] ?? null) === $fileName) {
                return true;
            }
        }

        return false;
    }
}
