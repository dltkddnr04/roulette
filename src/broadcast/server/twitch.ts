import { oauthService } from './authorization';

export const twitch = oauthService('twitch', {
  endpoint: 'https://id.twitch.tv/oauth2/authorize',
  token: 'https://id.twitch.tv/oauth2/token',
  pkce: true,
  params({ clientId, redirect, state, chat, donation }) {
    return {
      client_id: clientId,
      redirect_uri: redirect,
      response_type: 'code',
      scope: [chat && 'user:read:chat', donation && 'bits:read'].filter(Boolean).join(' '),
      state,
    };
  },
});
