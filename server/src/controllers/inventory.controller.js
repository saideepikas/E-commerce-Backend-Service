export function createInventoryController({ inventoryService }) {
  return {
    listBatches: async (req, res) =>
      res.status(200).json(await inventoryService.listBatches(req.validatedQuery)),
    receiveBatch: async (req, res) =>
      res
        .status(201)
        .json({ data: await inventoryService.receiveBatch(req.validatedBody, req.auth.user.id) }),
    adjustBatch: async (req, res) =>
      res.status(201).json({
        data: await inventoryService.adjustBatch(
          req.validatedParams.batchId,
          req.validatedBody,
          req.auth.user.id,
        ),
      }),
    movements: async (req, res) =>
      res.status(200).json(await inventoryService.listMovements(req.validatedQuery)),
    alerts: async (req, res) =>
      res.status(200).json(await inventoryService.listAlerts(req.validatedQuery)),
    dismissAlert: async (req, res) =>
      res.status(200).json({
        data: await inventoryService.dismissAlert(req.validatedParams.alertId, req.auth.user.id),
      }),
  };
}
