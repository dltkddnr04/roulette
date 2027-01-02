import { oauthService } from './authorization';

// SOOP Developers configures the callback URL on the application. Its
// authorization documentation lists client_id and scope. Request state too
// and require its exact return through PendingGrants; never accept a callback
// without it. SOOP does not document state support, so live consent remains
// necessary to verify interoperability.
export const soop = oauthService('soop', {
  endpoint: 'https://openapi.sooplive.com/auth/code',
  token: 'https://openapi.sooplive.com/auth/token',
  params({ clientId, state }) {
    return { response_type: 'code', client_id: clientId, scope: 'broad_access_chatinfo', state };
  },
});
