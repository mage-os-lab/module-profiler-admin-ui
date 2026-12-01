<?php
/**
 * Copyright © Mage-OS. All rights reserved.
 * See LICENSE.txt / LICENSE_AFL.txt for license details.
 */
declare(strict_types=1);

namespace MageOS\ProfilerAdminUi\Block\Adminhtml;

use Magento\Backend\Block\Template;
use Magento\Backend\Block\Template\Context;
use MageOS\ProfilerAdminUi\Model\ReportRepository;

/**
 * Supplies the viewer with its run list and endpoints.
 *
 * Only the run index is rendered into the page; the report bodies are fetched on demand, so opening the
 * page stays cheap no matter how many runs are stored.
 */
class Report extends Template
{
    /**
     * @var ReportRepository
     */
    private $reportRepository;

    /**
     * @param Context $context
     * @param ReportRepository $reportRepository
     * @param array<string, mixed> $data
     */
    public function __construct(Context $context, ReportRepository $reportRepository, array $data = [])
    {
        parent::__construct($context, $data);
        $this->reportRepository = $reportRepository;
    }

    /**
     * Recorded runs, newest first.
     *
     * @return array<int, array<string, mixed>>
     */
    public function getRuns(): array
    {
        return $this->reportRepository->getList();
    }

    /**
     * Config handed to the JS component. Values are JSON-encoded by the template's escaper.
     *
     * @return array<string, mixed>
     */
    public function getViewerConfig(): array
    {
        return [
            'dataUrl' => $this->getUrl('*/*/data'),
            'runs'    => $this->getRuns(),
            /* A `file` request parameter opens that run, so a report can be linked to. */
            'file'    => (string)$this->getRequest()->getParam('file', ''),
            'labels'  => [
                'search'    => (string) __('Search runs…'),
                'noMatches' => (string) __('No runs match.'),
                'truncated' => (string) __('Showing the first %1 of %2 runs - refine your search.'),
            ],
        ];
    }

    /**
     * @return string
     */
    public function getClearUrl(): string
    {
        return $this->getUrl('*/*/clear');
    }
}
