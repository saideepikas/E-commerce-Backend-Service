export function createCartController({ service, paymentService }) {
  return {
    get: async (req, res) =>
      res.status(200).json({ data: await service.getCart(req.auth.user.id) }),
    add: async (req, res) =>
      res.status(201).json({ data: await service.addItem(req.auth.user.id, req.validatedBody) }),
    update: async (req, res) =>
      res.status(200).json({
        data: await service.setQuantity(
          req.auth.user.id,
          req.validatedParams.itemId,
          req.validatedBody.quantity,
        ),
      }),
    remove: async (req, res) => {
      await service.removeItem(req.auth.user.id, req.validatedParams.itemId);
      res.status(204).end();
    },
    checkout: async (req, res) => {
      const result = await service.checkout(req.auth.user.id);
      const payment = await paymentService.createOrderPayment(result);
      res.status(201).json({ data: { ...result, payment } });
    },
  };
}
