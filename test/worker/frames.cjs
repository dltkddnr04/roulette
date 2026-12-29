function twitchEvent(type, id, event) {
  return JSON.stringify({
    metadata: { message_type: 'notification', message_id: id },
    payload: {
      subscription: { type, version: '1', condition: { broadcaster_user_id: '230', user_id: '230' } },
      event: { broadcaster_user_id: '230', ...event },
    },
  });
}
const cheer = twitchEvent('channel.cheer', 'private-t-gift', {
  is_anonymous: false,
  user_id: 'private-acct',
  user_name: 'June',
  bits: 300,
});
const twitch = [
  twitchEvent('channel.chat.message', 'm1', {
    message_id: 'private-t-chat',
    chatter_user_id: 'private-acct',
    chatter_user_name: 'June',
    message: { text: '!참가' },
  }),
  twitchEvent('channel.chat.message', 'm2', {
    message_id: 'private-t-ignore',
    chatter_user_id: 'ignore',
    chatter_user_name: 'Ignore',
    message: { text: '!참가 다른사람' },
  }),
  cheer,
  cheer,
];
const packet = (name, data) => `42${JSON.stringify([name, JSON.stringify(data)])}`;
const chzzk = [
  packet('CHAT', {
    channelId: 'owner',
    senderChannelId: 'private-c-id',
    profile: { nickname: 'June' },
    content: '/join',
  }),
  packet('DONATION', {
    channelId: 'owner',
    donatorChannelId: 'private-c-id',
    donatorNickname: 'June',
    payAmount: '2200',
  }),
];
function gift(id, name, amount) {
  return JSON.stringify({
    code: 101,
    content: {
      amount,
      name,
      account: `private-${name.replaceAll(' ', '-')}`,
      message: 'private-donation-message',
      donation_id: id,
    },
  });
}
const overlay = 'https://toon.at/widget/alertbox/fixture-key';
module.exports = { twitch, chzzk, gift, overlay };
