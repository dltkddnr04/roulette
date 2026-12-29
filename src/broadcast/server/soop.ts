import { oauthService } from './authorization';

export const soop = oauthService('soop', {
  endpoint: 'https://openapi.sooplive.com/auth/code',
  token: 'https://openapi.sooplive.com/auth/token',
  // The GET flow uses the callback registered with SOOP and returns only a code.
  codeOnlyCallback: true,
  params: ({ clientId }) => ({ client_id: clientId, scope: 'broad_access_chatinfo' }),
});
