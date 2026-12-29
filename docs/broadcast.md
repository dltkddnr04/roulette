# 공유방에서 방송 연동하기

## 진행자가 할 일

1. **설정 → 공유 → 공유방**을 켭니다. QR, 공유 링크, 입장 코드는 같은 방으로 연결됩니다.
2. **경기 중 접수**에서 원하는 방식을 고릅니다. QR 없이 방송 시청자만 받으려면 **QR·입장 코드로 참가 허용**을 끕니다.
3. **방송 연동**을 열고 플랫폼을 선택합니다. Twitch, 치지직, SOOP은 채팅·후원 중 받을 항목을 선택한 뒤 **계정 연결**을 누릅니다. 방송 계정으로 로그인하고 권한을 승인합니다. **방송 앱 설정 필요**가 표시되면 아래의 [운영자 설정](#운영자-설정)이 먼저 필요합니다.
4. 투네이션은 [후원 알림 설정](https://help.toon.at/hc/ko/articles/900004640023)에서 복사한 **통합 알림창 URL**을 입력하고 **연결**을 누릅니다. `https://toon.at/widget/alertbox/…` 형식만 받습니다. 알림창 URL은 비공개로 보관하고 방송 화면과 공유 링크에 노출하지 마세요.
5. **연결됨**을 확인하고 필요한 플랫폼을 추가합니다. 연동 창을 닫아도 연결은 유지됩니다. 진행자 탭은 열어 두세요. 새로고침하거나 진행자 탭을 바꾸면 플랫폼을 다시 연결해야 합니다.

| 경기 중 접수 | 경기 준비부터 종료·취소까지 |
| --- | --- |
| 다음 경기에 반영 (기본) | 현재 명단과 구슬 수를 고정합니다. 신규 참여와 추가 구슬은 다음 경기 명단에 쌓입니다. 늦게 들어온 QR 참가자는 현재 경기를 관전할 수 있습니다. |
| 접수 일시 중지 | QR·코드 신규 입장을 막고 채팅 참여와 후원 구슬 지급을 건너뜁니다. 이때 건너뛴 참여는 나중에 지급하지 않습니다. 기존 QR 참가자는 재접속할 수 있습니다. |

일시 중지는 게임의 참가 접수에만 적용됩니다. 플랫폼은 계속 후원을 받을 수 있으므로 방송에서 접수 시간을 미리 안내하세요. 경기를 취소하면 접수가 다시 열립니다. 준비 도중 진행자가 나가거나 준비 시간이 2분을 넘겨도 잠금을 풉니다. QR·코드를 별도로 닫았다면 해당 설정은 유지됩니다.

## 구슬 배정

- 채팅은 `!참가`, `!join`, `/join` 중 하나만 정확히 보내면 한 계정에 구슬 1개를 배정합니다. 앞뒤 공백과 영문 대소문자를 무시합니다. 공통 명령어는 쉼표로 나눠 바꿀 수 있습니다.
- 후원은 기본으로 건당 구슬 1개입니다. **후원 금액에 따라 구슬 추가**를 켜면 매 건의 금액을 설정한 단위로 나눈 몫을 지급합니다. 나머지는 다음 후원에 합산하지 않습니다. 단위와 상한을 편집한 뒤 Enter를 누르거나 입력 칸 밖을 누르면 이후 후원부터 적용됩니다.
- 예를 들어 치지직에서 단위를 1,000원, 계정별 후원 상한을 4개로 정하면 2,500원에 2개, 이어서 3,000원에 남은 2개를 받습니다. 같은 계정으로 채팅 참여까지 하면 합계 5개입니다.
- 후원 상한의 기본값은 플랫폼별 계정당 100개입니다. QR·채팅·후원을 합쳐 한 방에 구슬은 1,000개까지입니다. 표시 이름이 같아도 플랫폼과 계정이 다르면 별도 참가자로 구분합니다. QR 이름과 방송 계정은 자동으로 합치지 않습니다. 익명·비공개 또는 계정을 식별할 수 없는 후원은 제외합니다.
- 명단과 구슬은 다음 경기에도 유지됩니다. **연결 끊기**는 수신을 중단합니다. **방송 참가자 초기화**를 두 번 눌러 확인하면 모든 방송 참가자와 지급 대기 중인 참여를 지우고 QR 참가자는 남깁니다. 연결이 유지된 플랫폼에서는 새로 참여할 수 있습니다.

| 플랫폼 | 채팅 | 후원으로 인정하는 이벤트 | 배수 옵션의 초기 단위 |
| --- | --- | --- | --- |
| Twitch | 채널 메시지 | Bits 응원(`channel.cheer`) | 100비트 |
| 치지직 | 채널 메시지 | 채팅·영상 후원의 `payAmount` | 1,000원 |
| SOOP(구 아프리카TV) | 채널 메시지 | 별풍선·애드벌룬·영상풍선의 개수 | 10개 |
| 투네이션 | 미지원 | 통합 알림창의 식별 가능한 후원 | 1,000캐시 |

구독, 선물 구독, 외부 결제와 별도 미션 정산은 구슬로 환산하지 않습니다. 플랫폼별 단위는 독립적으로 설정합니다.

## 운영자 설정

OAuth 앱 등록은 서비스 운영자가 플랫폼별로 한 번 진행합니다. 실제 서비스의 스킴과 호스트를 포함한 **정확한 콜백 주소**를 사용하세요. 설정 창에도 현재 접속 주소 기준으로 표시됩니다. 앱 등록과 권한 승인은 각 플랫폼의 개발자 콘솔에서 진행합니다.

| 플랫폼 | 콜백 경로 | Worker 설정 | 권한과 연결 방식 |
| --- | --- | --- | --- |
| Twitch | `/api/broadcast/twitch/callback` | `TWITCH_CLIENT_ID`, Confidential 앱이면 `TWITCH_CLIENT_SECRET` 추가 | [PKCE 코드 방식](https://dev.twitch.tv/docs/authentication/getting-tokens-oauth/)으로 연결합니다. [채팅](https://dev.twitch.tv/docs/eventsub/reference/chat/)은 `user:read:chat`, [응원](https://dev.twitch.tv/docs/eventsub/reference/channel/)은 `bits:read`를 요청합니다. |
| 치지직 | `/api/broadcast/chzzk/callback` | `CHZZK_CLIENT_ID`, `CHZZK_CLIENT_SECRET` | [로그인 리디렉션 URL](https://chzzk.gitbook.io/chzzk/chzzk-api/authorization)과 필요한 [채팅 조회·후원 조회 권한](https://chzzk.gitbook.io/chzzk/chzzk-api/session)을 등록합니다. |
| SOOP | `/api/broadcast/soop/callback` | `SOOP_CLIENT_ID`, `SOOP_CLIENT_SECRET` | [인가 코드와 토큰](https://developers.sooplive.co.kr/docs/api/auth-token)용 리디렉션 주소를 등록합니다. 방송 계정에 [채팅 SDK](https://developers.sooplive.co.kr/docs/chatsdk/overview)와 `broad_access_chatinfo` 권한이 필요합니다. |
| 투네이션 | 없음 | 없음 | 진행자가 [통합 알림창](https://help.toon.at/hc/ko/articles/900003814186) URL을 입력합니다. |

예를 들어 이 저장소의 기본 배포 주소를 쓴다면 Twitch에 등록할 콜백은 `https://marble-roulette.alice-data-lab.workers.dev/api/broadcast/twitch/callback`입니다. 로컬 개발은 [.dev.vars.example](../.dev.vars.example)을 `.dev.vars`로 복사한 뒤 사용할 플랫폼의 값만 채우세요. 플랫폼이 로컬 주소를 허용하는지 확인하고 로컬용 콜백도 등록합니다.

```sh
pnpm run build
pnpm exec wrangler dev --local
```

운영 환경에서는 Cloudflare **Workers & Pages → 대상 Worker → Settings → Variables and Secrets**를 사용하거나 다음 명령 중 필요한 항목만 실행합니다. `wrangler secret put`은 새 Worker 버전을 즉시 배포하므로 운영 반영 시점에 실행하세요. 단계적 배포가 필요하다면 [Cloudflare의 버전별 비밀값 관리](https://developers.cloudflare.com/workers/configuration/secrets/)를 사용하세요. 값은 대화형 입력창에 넣고 저장소, 정적 번들, 채팅에 넣지 마세요. Twitch Public 앱은 비밀키를 생략하세요.

```sh
pnpm exec wrangler secret put TWITCH_CLIENT_ID
pnpm exec wrangler secret put TWITCH_CLIENT_SECRET
pnpm exec wrangler secret put CHZZK_CLIENT_ID
pnpm exec wrangler secret put CHZZK_CLIENT_SECRET
pnpm exec wrangler secret put SOOP_CLIENT_ID
pnpm exec wrangler secret put SOOP_CLIENT_SECRET
```

`GET /api/broadcast/platforms`는 설정된 플랫폼 이름만 반환합니다. 앱 등록, 키의 유효성, 권한 승인 여부는 실제 방송 계정으로 연결해 확인해야 합니다. `wrangler.jsonc`에서 `/api/*`는 정적 페이지에 앞서 Worker가 처리합니다. 현재 호환 날짜에서는 [요청 중단 감지와 리디렉션 차단 설정](https://developers.cloudflare.com/workers/configuration/compatibility-flags/)이 필요합니다.

## 데이터 흐름과 한계

- Worker는 활성 진행자와 같은 출처의 요청만 처리합니다. 앱 비밀키는 서버에 둡니다. OAuth 인증 창은 일회용 상태값과 짧은 수명의 HttpOnly 쿠키를 사용합니다. 로그인 액세스·갱신 토큰과 알림창 주소는 진행자 탭의 연결이 살아 있는 동안 메모리에 보관합니다. 로그인 창이 차단되면 팝업을 허용하고, 로그인 도중 창을 닫았다면 **취소** 후 다시 연결하세요.
- [Twitch EventSub](https://dev.twitch.tv/docs/eventsub/handling-websocket-events/)와 치지직의 실시간 소켓은 진행자 탭에서 열고, 치지직 세션 발급·구독은 Worker가 처리합니다. SOOP 공식 SDK는 별도 샌드박스 프레임에서 실행합니다. 일반 참가자 브라우저에는 해당 SDK를 불러오지 않습니다.
- 투네이션은 Worker가 고정된 `toon.at` 위젯과 `ws.toon.at` 소켓에 접속해 필요한 필드만 진행자에게 스트리밍합니다. [공개된 호환 구현](https://github.com/bbobbogi/stream4j/blob/main/src/main/java/io/github/bbobbogi/stream4j/toonation/ToonationChat.java)을 참고한 방식이어서 위젯 형식이 바뀌면 어댑터 업데이트가 필요할 수 있습니다.
- 공유방은 닉네임, 플랫폼, 구슬 수, 참가 순서 등을 공유합니다. 계정과 이벤트 ID는 방·플랫폼별로 해시해 중복 확인에 사용합니다. 채팅 본문, 원래 계정 ID, 개별 후원액과 로그인 정보는 공유방 명단·리플레이에 포함하지 않습니다. 게임 기록과 녹화에는 표시 이름과 구슬 수가 남을 수 있습니다.
- 방 서버는 진행자가 제출한 참여 정보를 기준으로 처리합니다. 같은 이벤트 ID의 재전송은 중복 지급하지 않도록 최근 후원 2,000건의 식별값을 유지합니다. 고유 ID가 제공되지 않는 경우 수신 건마다 ID를 만들므로 플랫폼이 별개로 재발송한 알림은 완전히 구분할 수 없습니다. 연결이 끊긴 시간의 후원은 소급 보장되지 않습니다. 실제 지급·정산 내역은 플랫폼 기록으로 확인하세요.

## 검증과 플랫폼 확장

`pnpm run check`는 명령어, 금액 계산, 중복, 재접속, 구슬 상한과 경기 경계를 검사합니다. `pnpm run test:worker`는 별도의 모의 플랫폼 Worker를 연결해 OAuth와 WebSocket 업그레이드를 확인합니다. `pnpm run test:browser`는 Chromium과 모바일 WebKit에서 실제 공유방에 모의 방송 이벤트를 보내 두 경기의 명단을 비교합니다. 실제 결제는 발생하지 않습니다.

실제 계정을 확인할 때는 테스트용 방에서 QR 참가자 한 명과 채팅 참여 한 명을 먼저 확인합니다. 지원하는 플랫폼은 테스트 알림을 사용하세요. 익명 또는 계정 정보가 없는 테스트 알림은 지급 대상에서 빠집니다. 방송 전 접수 중지 안내와 금액 기준, 상한을 확인하세요.

새 플랫폼은 [플랫폼 목록](../src/broadcast/platforms.ts)에 이름·단위·기본값을 추가합니다. [공통 인터페이스](../src/broadcast/types.ts)의 `BroadcastConnector`를 구현해 [연결 관리 모듈](../src/broadcast/session.ts)에 동적 로더를 등록합니다. 서버 인증·수신이 필요하면 [Worker 라우트](../src/broadcast/server/routes.ts)와 해당 제공자의 인증 설정을 연결합니다. 어댑터는 확인한 채팅·후원 이벤트만 넘기고, 명령어·배수·대기열·명단 정책은 공통 모듈을 사용합니다.
