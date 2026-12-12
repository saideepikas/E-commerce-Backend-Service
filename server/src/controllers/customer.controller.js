export function createCustomerController(authService) {
  return {
    getProfile: async (request, response) => {
      response.status(200).json({ data: await authService.getProfile(request.auth.user.id) });
    },
    updateProfile: async (request, response) => {
      response.status(200).json({
        data: await authService.updateProfile(request.auth.user.id, request.validatedBody),
      });
    },
    getAddress: async (request, response) => {
      response.status(200).json({ data: await authService.getAddress(request.auth.user.id) });
    },
    saveAddress: async (request, response) => {
      response.status(200).json({
        data: await authService.saveAddress(request.auth.user.id, request.validatedBody),
      });
    },
  };
}
