export function createAnalyticsController({ analyticsService }) {
  return {
    dashboard: async (req, res) =>
      res.status(200).json({ data: await analyticsService.dashboard(req.validatedQuery) }),
  };
}
