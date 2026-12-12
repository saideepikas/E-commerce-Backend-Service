export function createOrderController({ orderService }) {
  return {
    listCustomer: async (req, res) =>
      res
        .status(200)
        .json(await orderService.list({ userId: req.auth.user.id, query: req.validatedQuery })),
    getCustomer: async (req, res) =>
      res.status(200).json({
        data: await orderService.get(req.validatedParams.orderId, { userId: req.auth.user.id }),
      }),
    cancelCustomer: async (req, res) =>
      res.status(200).json({
        data: await orderService.cancel(req.validatedParams.orderId, {
          actorId: req.auth.user.id,
          reason: req.validatedBody.reason,
        }),
      }),
    listAdmin: async (req, res) =>
      res.status(200).json(await orderService.list({ admin: true, query: req.validatedQuery })),
    getAdmin: async (req, res) =>
      res
        .status(200)
        .json({ data: await orderService.get(req.validatedParams.orderId, { admin: true }) }),
    cancelAdmin: async (req, res) =>
      res.status(200).json({
        data: await orderService.cancel(req.validatedParams.orderId, {
          admin: true,
          actorId: req.auth.user.id,
          reason: req.validatedBody.reason,
        }),
      }),
    status: async (req, res) =>
      res.status(200).json({
        data: await orderService.setStatus(req.validatedParams.orderId, {
          ...req.validatedBody,
          actorId: req.auth.user.id,
        }),
      }),
    dispatch: async (req, res) =>
      res.status(200).json({
        data: await orderService.dispatch(
          req.validatedParams.orderId,
          req.validatedBody,
          req.auth.user.id,
        ),
      }),
    refund: async (req, res) =>
      res.status(200).json({
        data: await orderService.recordRefund(
          req.validatedParams.orderId,
          req.validatedBody,
          req.auth.user.id,
        ),
      }),
  };
}
