export function createGmailSettingsController({ gmailSettingsService, mailer, config }) {
  return {
    getStatus: async (_request, response) => {
      response.status(200).json({ data: await gmailSettingsService.getStatus() });
    },
    saveConfiguration: async (request, response) => {
      const data = await gmailSettingsService.saveConfiguration(
        request.auth.user.id,
        request.validatedBody,
      );
      response.status(200).json({ data });
    },
    connect: async (request, response) => {
      const authorizationUrl = await gmailSettingsService.beginConnection(request.auth.sessionId);
      response.status(200).json({ data: { authorizationUrl } });
    },
    callback: async (request, response) => {
      await gmailSettingsService.completeConnection({
        adminSessionId: request.auth.sessionId,
        state: request.query.state,
        code: request.query.code,
        providerError: request.query.error,
      });
      response.redirect(302, `${config.clientOrigin}/admin/profile?gmail=connected`);
    },
    sendTestEmail: async (request, response) => {
      const data = await gmailSettingsService.sendTestEmail(
        request.validatedBody.recipientEmail,
        mailer,
      );
      response.status(202).json({ data });
    },
    disconnect: async (_request, response) => {
      await gmailSettingsService.disconnect();
      response.status(204).end();
    },
  };
}
