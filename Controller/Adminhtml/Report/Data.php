<?php
/**
 * Copyright © Mage-OS. All rights reserved.
 * See LICENSE.txt / LICENSE_AFL.txt for license details.
 */
declare(strict_types=1);

namespace MageOS\ProfilerAdminUi\Controller\Adminhtml\Report;

use Magento\Backend\App\Action;
use Magento\Backend\App\Action\Context;
use Magento\Framework\App\Action\HttpGetActionInterface;
use Magento\Framework\Controller\Result\Json;
use Magento\Framework\Controller\ResultFactory;
use MageOS\ProfilerAdminUi\Model\ReportRepository;

/**
 * Serves one report as JSON to the viewer.
 *
 * The `file` parameter is attacker-reachable, so ReportRepository basename()s it and requires it to be
 * present in the index before opening anything.
 */
class Data extends Action implements HttpGetActionInterface
{
    public const ADMIN_RESOURCE = 'MageOS_ProfilerAdminUi::viewer';

    /**
     * @var ReportRepository
     */
    private $reportRepository;

    /**
     * @param Context $context
     * @param ReportRepository $reportRepository
     */
    public function __construct(Context $context, ReportRepository $reportRepository)
    {
        parent::__construct($context);
        $this->reportRepository = $reportRepository;
    }

    /**
     * @return Json
     */
    public function execute()
    {
        /** @var Json $result */
        $result = $this->resultFactory->create(ResultFactory::TYPE_JSON);

        $report = $this->reportRepository->get((string)$this->getRequest()->getParam('file', ''));
        if ($report === null) {
            return $result->setHttpResponseCode(404)
                ->setData(['error' => (string)__('Report not found.')]);
        }

        return $result->setData($report);
    }
}
