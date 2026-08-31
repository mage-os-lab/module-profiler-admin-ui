<?php
/**
 * Copyright © Mage-OS. All rights reserved.
 * See LICENSE.txt / LICENSE_AFL.txt for license details.
 */
declare(strict_types=1);

namespace MageOS\ProfilerAdminUi\Controller\Adminhtml\Report;

use Magento\Backend\App\Action;
use Magento\Backend\App\Action\Context;
use Magento\Framework\App\Action\HttpPostActionInterface;
use Magento\Framework\Controller\Result\Redirect;
use Magento\Framework\Controller\ResultFactory;
use MageOS\ProfilerAdminUi\Model\ReportRepository;

/**
 * Deletes every stored report. POST only, so Magento's form key protects it.
 */
class Clear extends Action implements HttpPostActionInterface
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
     * @return Redirect
     */
    public function execute()
    {
        $removed = $this->reportRepository->clear();
        $this->messageManager->addSuccessMessage(
            (string)__('Removed %1 profiler report(s).', $removed)
        );

        /** @var Redirect $redirect */
        $redirect = $this->resultFactory->create(ResultFactory::TYPE_REDIRECT);

        return $redirect->setPath('*/*/index');
    }
}
