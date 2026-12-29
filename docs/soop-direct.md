# SOOP 채팅·후원 연동 검토

**개발 중** · SOOP은 출시 제품의 설정 화면, 인증 경로, 서버 연결과 배포 번들에서 제외했습니다. 이전 공유방에 저장된 참가자와 구슬 수는 유지합니다. 새로 연결하거나 추가 구슬을 지급할 수는 없습니다.

[실험 코드](../experiments/soop/)는 모의 테스트용입니다. 운영 환경에 예전 앱 키나 설정이 남아 있어도 활성화되지 않습니다.

2026-12-29에 SOOP 국내 서비스의 공개 구현과 공식 문서를 대조했습니다.

**서버가 SOOP 채팅 WebSocket에 직접 연결하는 구현은 있습니다.** 공개 방송을 시청자 자격으로 읽거나 방송인 OAuth로 입장 정보를 받아 연결합니다. 둘 다 소켓 규격과 이벤트 해석을 클라이언트가 직접 관리합니다. 공식 SDK와 직접 연결 방식을 비교한 결과를 아래에 정리했습니다.

## 선택 기준

| 방법 | 필요한 것 | 토큰과 연결 위치 | 확인된 한계 |
| --- | --- | --- | --- |
| 공개 방송 읽기 | 방송인 ID와 공개 생방송 | 서버가 시청자로 접속. 방송인 토큰을 받지 않음 | 채널 소유를 증명할 수 없음. 공개 시청에 제한이 있으면 중단해야 함 |
| 방송인 OAuth 후 직접 연결 | 앱 승인, 방송인 동의, 방송별 입장 정보 | 서버가 OAuth 토큰을 SOOP API에만 쓰고 소켓에는 별도 입장권을 사용 | 독자 소켓에 대한 공개 지원 규격과 허용 여부 미확인 |
| 서버에서 공식 Chat SDK 실행 | 앱 승인과 방송인 동의, 브라우저 런타임 | 별도 서버 또는 Browser Run의 격리된 브라우저에서 실행 | 서버 비용과 브라우저 장애 대응 필요 |
| SOOP 확장 프로그램 | 확장 프로그램 심사, 방송인의 설치와 실행 | 방송인 환경에서 SDK가 이벤트를 수신 | 실행 창에 의존. 전달받은 후원을 서버에서 독립 검증하기 어려움 |

[Chat SDK 개요](https://developers.sooplive.com/docs/chatsdk/overview)와 [접속 문서](https://developers.sooplive.com/docs/chatsdk/connection)는 JavaScript 브라우저 환경과 본인 방송 연결을 안내합니다. [인증 문서](https://developers.sooplive.com/docs/api/auth-token)의 `broad_access_chatinfo`는 채팅과 후원 메시지를 포함합니다. [Consent 권한 신청](https://developers.sooplive.com/docs/chatsdk/getting-started)에는 별도 심사가 있습니다.

[SOOP 개발자 이용약관](https://developers.sooplive.com/terms) 제11조 제2항은 회사가 안내한 방법 외의 서비스 접근과 이용자 정보의 무단 수집 등을 금지합니다. 제12조는 API 및 SDK 권한을 설명합니다. **앱 승인만으로 독자 WebSocket 접속까지 허용된다고 판단할 근거는 찾지 못했습니다.** 운영에 사용하려면 서버용 접속 방법과 허용 범위를 [SOOP에 확인](https://developers.sooplive.com/my/support)하는 편이 안전합니다. 추첨에 후원 수량을 반영하는 규칙과 닉네임 표시 범위도 함께 설명하세요.

## 소스에서 확인한 차이

- [OBSMultiDanmakuPlugin의 검증 기록](https://github.com/yuhan2680/OBSMultiDanmakuPlugin/blob/23119a52abe96ac7677a56d17c2625acc5ff78f9/docs/acceptance.md#L81-L85)에 따르면 개발자는 공개 방송 85초 동안 채팅 108건과 선물 1건을 받았습니다. 선물의 구체적인 종류는 적지 않았습니다. 같은 기록에서 승인된 방송인 계정으로는 확인하지 못했다고 밝힙니다. [시청자와 방송인 경로](https://github.com/yuhan2680/OBSMultiDanmakuPlugin/blob/23119a52abe96ac7677a56d17c2625acc5ff78f9/internal/platform/extra/soop.go#L46-L148)가 분리돼 있어 토큰 취급을 비교하기 좋습니다.
- [stream4j](https://github.com/bbobbogi/stream4j/blob/7c05b93e80eeb35be83c80719344b757bb4eb416/src/main/java/io/github/bbobbogi/stream4j/soop/SOOPChat.java#L289-L381)와 [soop-chat-client](https://github.com/wei756/soop-chat-client/blob/0d7d97b3b10ae70588443e3e1ab589ff21487a67/src/SoopChatClient.ts#L102-L118)는 방송 정보에서 채팅 호스트와 포트를 읽고, 포트에 1을 더해 `chat` 하위 프로토콜로 연결합니다. [streaming-rs의 12월 23일 수정](https://github.com/mrjimin/streaming-rs/commit/9da52be10732e7c1540eaf9f0a3e04f1775174aa)도 이 협상 조건을 다룹니다.
- [stream4j의 입장 처리](https://github.com/bbobbogi/stream4j/blob/7c05b93e80eeb35be83c80719344b757bb4eb416/src/main/java/io/github/bbobbogi/stream4j/soop/chat/SOOPPacket.java#L91-L104)는 채팅방 번호를 쓰고, [rust-srec](https://github.com/hua0512/rust-srec/blob/6a3b8b7f7e8be13d2b7785651c543867f3d77800/crates/platforms/src/extractor/platforms/soop/danmu.rs#L385-L414)과 [Moblin](https://github.com/eerimoq/moblin/blob/86f9dc459f74f4490c851df2aec925c799404feb/Moblin/StreamingPlatforms/Soop/SoopChat.swift#L109-L125)은 방송별 값 `FTK`도 보냅니다. 한 구현의 입장 절차를 모든 방송에 적용하려면 추가 검증이 필요합니다.
- [DonationAPI의 방송 확인](https://github.com/RTUStudio/DonationAPI/blob/95290b276418a110176c16d6e3844bb0b79ba62f/Services/SOOP/src/main/java/kr/rtustudio/donation/service/soop/SoopLiveMonitor.java#L77-L113)과 [소켓 연결](https://github.com/RTUStudio/DonationAPI/blob/95290b276418a110176c16d6e3844bb0b79ba62f/Services/SOOP/src/main/java/kr/rtustudio/donation/service/soop/net/socket/SoopClient.java#L149-L179)은 OAuth 토큰과 채팅 입장권을 구분합니다. 공개 개발 문서에서는 SDK가 사용하는 `/broad/access/chatinfo`의 직접 호출 계약이나 바이너리 규격을 확인하지 못했습니다.
- [방송별 포트 관측 기록](https://github.com/3K-PokeClip/PokeClip-mono/blob/621b38a48387a8a7761df04ed6509e712d30bc48/infra/terraform/prod/platform/README.md#L182-L199)에는 8001, 8041, 8061, 9001이 등장합니다. 관측 당시의 표본이므로 포트가 바뀌면 새 표본을 검토해야 합니다. [PokeClip의 서버 구현](https://github.com/3K-PokeClip/PokeClip-mono/blob/621b38a48387a8a7761df04ed6509e712d30bc48/services/chat-collector/src/main/java/com/pokeclip/chat/collector/soop/chat/SoopChatBrowser.java#L18-L26)은 서버 Chromium 하나에 방송별 브라우저 컨텍스트를 분리하고, [공식 SDK 콜백](https://github.com/3K-PokeClip/PokeClip-mono/blob/621b38a48387a8a7761df04ed6509e712d30bc48/services/chat-collector/src/main/java/com/pokeclip/chat/collector/soop/chat/SoopChatPage.java#L37-L64)으로 데이터를 수신합니다. Browser Run 없이 공식 SDK를 서버에 두려는 경우의 참고 사례입니다.
- [SOOP 확장 프로그램 가이드](https://developers.sooplive.com/docs/extensions/guide)에는 `chat.listen()`이 있습니다. [추첨 확장 프로그램](https://github.com/emop99/afreecaTV_extention/blob/1273587c892268380e06e228056828def1177ad0/js/modules/afreeca.js#L17-L27)과 [수신 코드](https://github.com/emop99/afreecaTV_extention/blob/1273587c892268380e06e228056828def1177ad0/js/modules/afreeca.js#L116-L126)가 예시입니다. [SOOP 핀볼 수집기](https://github.com/beomwon/soop-pinball-collector#readme)는 방송 페이지에서 신호를 받아 풍선 종류별 선택, 수량별 티켓과 보너스를 적용합니다.

공개 소스마다 사용 조건이 다릅니다. [streaming-rs](https://github.com/mrjimin/streaming-rs/blob/main/LICENSE)와 [soopapi](https://github.com/getCurrentThread/soopapi/blob/develop/LICENSE)는 MIT, [OBSMultiDanmakuPlugin](https://github.com/yuhan2680/OBSMultiDanmakuPlugin/blob/main/LICENSE)과 [DonationAPI](https://github.com/RTUStudio/DonationAPI/blob/main/LICENSE)는 GPLv3입니다. 이번 확인에는 타 프로젝트의 코드를 제품에 포함하지 않았습니다.

## 제품에서 분리하기 전의 검증 기록

아래 결과는 당시의 시제품에서 얻었습니다. 현재 출시 빌드의 참가 처리 단계에서는 SOOP 이벤트를 거절합니다.

1. **로컬 Workers 전송 시험** — 프로젝트에 설치된 workerd의 Durable Object에서 루프백 서버로 별도 포트 연결을 열었습니다. `Sec-WebSocket-Key` 대소문자, `chat` 협상, 한글과 이모지의 바이너리 왕복을 확인했습니다. [Workers 문서](https://developers.cloudflare.com/workers/runtime-apis/websockets/)에 맞춰 `accept()` 전에 `binaryType`을 `arraybuffer`로 설정했습니다.
2. **모의 직결 시험** — 외부 요청을 로컬 모의 Worker로 보내 네 포트의 정상 시나리오와 인증 거부, 리디렉션, 계정·채팅방 불일치, 잘못된 호스트·포트, 비정상 프레임 등 실패 시나리오 12개를 확인했습니다. 합성 채팅과 세 종류의 선물을 실제 [참가 계산](../src/broadcast/server/entries.ts)과 [명단 배정](../src/broadcast/server/enrollment.ts)에 넣었습니다. 후원 10개당 구슬 1개, 계정별 후원 상한 5개에서 세 명이 각각 3개, 3개, 5개를 받았습니다. 같은 참가 기록을 다시 적용했을 때 추가된 구슬은 0개였습니다.
3. **공식 SDK 호환 시험** — 공식 스크립트를 원본 그대로 로드하고 로컬 Chromium에서 가짜 OAuth 값과 모의 방송 정보를 사용했습니다. 수정 전에는 보안 정책이 8041 포트를 차단했습니다. 수정 후 예상 주소로 연결을 시도했습니다. 별도 모의 소켓에서 입장 전 후원 99개는 무시했고 입장 후 `!참가`와 일반 29개, 애드벌룬 30개, 영상풍선 50개를 각각 한 번 전달했습니다. 로그인과 본인 입장은 [서로 다른 이벤트](https://developers.sooplive.com/docs/chatsdk/get-message)입니다.

[공식 후원 이벤트](https://developers.sooplive.com/docs/chatsdk/donation-message)의 수량은 풍선 개수입니다. 일반 별풍선 필드에는 재연결 전후 동일 결제 여부를 보장하는 고유 거래 ID가 명시되어 있지 않습니다. 동일 기록의 재처리를 막는 시험으로 플랫폼 재전송까지 제거된다고 판단할 수 없습니다. 같은 사람이 같은 개수로 연속 후원해도 각각 유효할 수 있습니다.

## 분리된 실험의 검증 방법

저장소 루트에서 첫 번째 명령으로 입장 전 수신 차단과 요청 필터를, 두 번째 명령으로 Chromium과 WebKit의 보안 정책을 검사합니다. 두 검사 모두 모의 데이터를 사용하며 SOOP 계정이나 Browser Run이 필요 없습니다.

```sh
node --test experiments/soop/soop.test.cjs
pnpm exec playwright test --config experiments/soop/playwright.config.cjs
```

## 개발 재개 시 확인할 항목

- 실제 방송이나 유료 후원은 사용하지 않았습니다. Cloudflare 운영망에서의 TLS 연결, 접속 허용, 방송별 포트, 무응답 후 재접속과 후원 누락·중복은 별도 검증 대상입니다.
- [Workers의 포트 규칙](https://developers.cloudflare.com/workers/configuration/compatibility-flags/#allow-specifying-a-custom-port-when-making-a-subrequest-with-the-fetch-api)은 목적지가 Cloudflare 프록시 뒤에 있을 때 추가 제약이 있습니다. 로컬 연결만으로 운영망의 도달 가능성을 보장할 수 없습니다.
- [외부 연결이 열린 Durable Object](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/)는 절전 상태로 전환되지 않습니다. Browser Run을 생략해도 [Durable Objects 사용량](https://developers.cloudflare.com/durable-objects/platform/pricing/)은 발생합니다. 진행자 퇴장과 방송 종료 때 연결을 해제하고, 인증 오류가 나면 중단하세요.
