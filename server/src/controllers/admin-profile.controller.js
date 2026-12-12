export function createAdminProfileController(authService) {
  return {
    changePassword: async (request, response) => {
      const data = await authService.changeAdminPassword(
        request.auth.user.id,
        request.validatedBody,
        request.auth.sessionId,
      );
      response.status(200).json({ data });
    },
  };
}
