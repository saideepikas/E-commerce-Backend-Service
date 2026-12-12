export function createPaymentController({ paymentService }) {
  return {
    publicConfig: (_req, res) => res.status(200).json({ data: paymentService.publicConfig() }),
    verify: async (req, res) =>
      res.status(200).json({
        data: await paymentService.verifyCheckout(
          req.auth.user.id,
          req.validatedParams.paymentId,
          req.validatedBody,
        ),
      }),
    webhook: async (req, res) =>
      res.status(200).json(
        await paymentService.handleWebhook({
          rawBody: req.body,
          signature: req.get('x-razorpay-signature'),
          eventId: req.get('x-razorpay-event-id'),
        }),
      ),
    recordRefund: async (req, res) =>
      res.status(200).json({
        data: await paymentService.recordManualRefund(
          req.validatedParams.orderId,
          req.validatedBody,
          req.auth.user.id,
        ),
      }),
  };
}
