# 방송 연동하기

## 진행자가 할 일

1. **설정 → 방송 → 방송 모드**를 켭니다. 방송만 켜면 QR과 입장 코드가 표시되지 않으며 공유 링크로 입장할 수 없습니다.
2. **경기 중 접수**에서 원하는 방식을 고릅니다. QR·입장 코드로도 참가자를 받으려면 **설정 → 공유 → 공유방**을 추가로 켭니다. 어느 쪽을 먼저 켜도 참가자 명단과 접수 정책은 하나입니다.
3. **방송 연동**을 열고 플랫폼을 선택합니다. Twitch와 치지직은 채팅·후원 중 받을 항목을 선택한 뒤 **계정 연결**을 누릅니다. 방송 계정으로 로그인하고 권한을 승인합니다. **방송 앱 설정 필요**가 표시되면 아래의 [운영자 설정](#운영자-설정)이 먼저 필요합니다.
4. 투네이션은 [후원 알림 설정](https://help.toon.at/hc/ko/articles/900004640023)에서 복사한 **통합 알림창 URL**을 입력하고 **연결**을 누릅니다. `https://toon.at/widget/alertbox/…` 형식만 받습니다. 알림창 URL은 비공개로 보관하고 방송 화면과 공유 링크에 노출하지 마세요.
5. **연결됨**을 확인하고 필요한 플랫폼을 추가합니다. 연동 창을 닫아도 연결은 유지됩니다. 진행자 탭은 열어 두세요. 새로고침하거나 진행자 탭을 바꾸면 플랫폼을 다시 연결해야 합니다. 같은 브라우저에서 같은 플랫폼의 연동을 두 개 이상 시작할 때는 먼저 열린 로그인을 완료하거나 취소하세요.

## 공유와 방송을 함께 사용할 때

- **공유방**만 끄면 QR 참가자의 관전 연결이 끊기고 재접속이 차단됩니다. 신규 입장만 막으려면 공유방을 켠 채 **QR·입장 코드로 참가 허용**을 끄세요.
- **방송 모드**만 끄면 서버가 플랫폼 연결과 진행 중인 로그인을 종료합니다. 다시 켜면 플랫폼을 새로 연결해야 합니다.
- 한쪽만 끄면 이미 받은 참가자와 구슬 수는 그대로입니다. 마지막 모드까지 끄면 방이 닫히고 이전 로컬 명단이 복원됩니다. 모드는 경기를 준비하기 전이나 종료한 뒤에 변경할 수 있습니다.

## 경기 중 접수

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
| 투네이션 | 미지원 | 통합 알림창의 식별 가능한 후원 | 1,000캐시 |

구독, 선물 구독, 외부 결제와 별도 미션 정산은 구슬로 환산하지 않습니다. 플랫폼별 단위는 독립적으로 설정합니다.

## 운영자 설정

OAuth 앱 등록은 서비스 운영자가 플랫폼별로 한 번 진행합니다. 실제 서비스의 스킴과 호스트를 포함한 **정확한 콜백 주소**를 사용하세요. 설정 창에도 현재 접속 주소 기준으로 표시됩니다. 앱 등록과 권한 승인은 각 플랫폼의 개발자 콘솔에서 진행합니다.

배포 전에 [wrangler.jsonc](../wrangler.jsonc)의 `BROADCAST_ORIGIN`을 실제 서비스의 HTTPS 출처로 맞춥니다. 경로, 쿼리, 끝 슬래시를 넣지 마세요. 예를 들어 기본값은 `https://marble-roulette.alice-data-lab.workers.dev`입니다. 운영용 OAuth 연결은 이 출처에서만 허용합니다. `http://localhost`와 `http://127.0.0.1`은 로컬 개발용 예외입니다. `Client ID`는 플랫폼 로그인 주소에 표시됩니다. `Client Secret`은 서버의 비밀값으로 보관합니다.

| 플랫폼 | 콜백 경로 | Worker 설정 | 권한과 연결 방식 |
| --- | --- | --- | --- |
| Twitch | `/api/broadcast/twitch/callback` | `TWITCH_CLIENT_ID`, Confidential 앱이면 `TWITCH_CLIENT_SECRET` 추가 | [PKCE 코드 방식](https://dev.twitch.tv/docs/authentication/getting-tokens-oauth/)으로 연결합니다. [채팅](https://dev.twitch.tv/docs/eventsub/reference/chat/)은 `user:read:chat`, [응원](https://dev.twitch.tv/docs/eventsub/reference/channel/)은 `bits:read`를 요청합니다. |
| 치지직 | `/api/broadcast/chzzk/callback` | `CHZZK_CLIENT_ID`, `CHZZK_CLIENT_SECRET` | [로그인 리디렉션 URL](https://chzzk.gitbook.io/chzzk/chzzk-api/authorization)과 [채팅 조회·후원 조회 권한](https://chzzk.gitbook.io/chzzk/chzzk-api/session)을 등록하고 [애플리케이션 심사](https://developers.chzzk.naver.com/termsDetail)를 진행합니다. |
| 투네이션 | 없음 | 없음 | 진행자가 [통합 알림창](https://help.toon.at/hc/ko/articles/900003814186) URL을 입력합니다. |

이 저장소의 기본 배포 주소를 사용하는 경우 아래 값을 그대로 등록합니다. 공유·방송 모드를 바꾸거나 방을 새로 만들어도 콜백은 같습니다.

- [Twitch 개발자 콘솔](https://dev.twitch.tv/console/apps)의 **OAuth Redirect URLs**에 `https://marble-roulette.alice-data-lab.workers.dev/api/broadcast/twitch/callback`을 추가합니다. [앱 등록 안내](https://dev.twitch.tv/docs/authentication/register-app/)에 따라 계정 이메일 인증과 2단계 인증을 마치세요.
- [치지직 개발자 센터](https://developers.chzzk.naver.com/)의 **로그인 리디렉션 URL**에 `https://marble-roulette.alice-data-lab.workers.dev/api/broadcast/chzzk/callback`을 등록합니다. 필요한 권한은 **채팅 메시지 조회**, **후원 조회** 두 가지입니다.

로컬 개발은 [.dev.vars.example](../.dev.vars.example)을 `.dev.vars`로 복사한 뒤 사용할 플랫폼의 값만 채우세요. 플랫폼이 로컬 주소를 허용하는지 확인하고 로컬용 콜백도 등록합니다.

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
```

`GET /api/broadcast/platforms`는 현재 출처에서 설정을 갖춘 플랫폼 이름만 반환합니다. 앱 등록, 키의 유효성, 권한 승인 여부는 실제 방송 계정으로 확인해야 합니다. `wrangler.jsonc`의 `/api/*` 경로는 정적 페이지보다 먼저 Worker가 처리합니다.

## 데이터 흐름과 한계

1. 진행자 탭은 방 자격 증명과 탭별 난수로 같은 출처의 `POST /api/rooms/{room}/broadcast/{provider}/authorize`를 호출합니다. 방 서버가 현재 진행자인지 확인한 뒤 동의 페이지 주소를 발급합니다. Twitch의 PKCE 검증값은 서버에만 둡니다.
2. 로그인 리디렉션에는 일시적으로 인가 코드가 들어갑니다. Worker가 두 플랫폼 모두에서 콜백 전용 `HttpOnly`·`SameSite=Lax` 쿠키와 로그인 요청의 `state` 값을 확인합니다. HTTPS에서는 `Secure`를 적용합니다. 팝업은 주소에서 쿼리를 지우고 해당 로그인에만 유효한 일회용 티켓을 돌려줍니다. 로그인 대기는 최대 5분, 티켓은 최대 30초간 유효합니다.
3. 진행자는 공유방 소켓으로 티켓과 접수 규칙을 보냅니다. 방 서버는 방·탭·플랫폼·연결 ID와 선택한 권한이 일치할 때만 인가 코드를 교환합니다. 액세스·갱신 토큰은 방 서버의 메모리에서 관리합니다. 토큰 교환, 갱신, 세션 조회, 구독, 후원 원문 수신용 공개 API는 제공하지 않습니다.
4. 방 서버가 [Twitch EventSub](https://dev.twitch.tv/docs/eventsub/handling-websocket-events/)와 치지직 실시간 소켓을 열고 직접 구독합니다. 투네이션은 진행자가 입력한 알림창 주소를 공유방 소켓으로 한 번 보내며, 서버가 `toon.at` 위젯과 `ws.toon.at` 소켓에만 접속합니다. [공개된 호환 구현](https://github.com/bbobbogi/stream4j/blob/main/src/main/java/io/github/bbobbogi/stream4j/toonation/ToonationChat.java)을 참고한 비공식 연동이므로 위젯 형식이 바뀌면 수정이 필요할 수 있습니다.
5. 이벤트 처리와 구슬 계산도 서버에서 수행합니다. 진행자와 참가자 모두 임의의 후원·채팅 이벤트를 제출할 수 없습니다. 게임 브라우저에는 명단과 경기 정보가 전달되고, 연동 상태와 경고는 진행자만 받습니다.

**보관과 종료**

공유방에는 닉네임, 플랫폼, 구슬 수, 참가 순서와 방·플랫폼별로 해시한 계정 및 이벤트 식별값이 남습니다. 게임 기록과 녹화에는 표시 이름과 구슬 수가 남을 수 있습니다. 채팅 본문, 원래 계정 ID, 개별 후원액, 오버레이 URL과 플랫폼 토큰을 명단·리플레이에 저장하지 않습니다. 게임 탭의 `sessionStorage`에는 기존 공유방 재접속 자격 증명이 남습니다. 플랫폼 토큰은 여기에 저장하지 않습니다.

**연결 끊기**, 방 종료·만료, 다른 진행자 탭으로 교체 시 서버가 관련 연결을 닫고 토큰을 폐기합니다. 네트워크 단절이 감지되면 기존 연결에 한해 10초간 같은 탭의 재접속을 기다립니다. 종료 신호 없이 진행자 응답이 5분 동안 사라져도 정리합니다. [Durable Object 재시작](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/)이나 배포로 서버 메모리가 초기화되면 다시 로그인하거나 알림창 URL을 다시 입력하세요. 서비스에서 연결을 끊은 뒤 플랫폼의 앱 승인까지 해제하려면 해당 계정의 연동 관리 화면에서 철회하세요.

**운영 주의사항**

로그인 쿠키, 인가 코드, 알림창 URL, 공유방 제어 메시지는 비공개 정보로 취급합니다. [Workers 로그 설정](https://developers.cloudflare.com/workers/observability/logs/workers-logs/)에서 자동 요청 기록과 추적을 끄고 쿼리 문자열을 가립니다. 별도의 실시간 로그·프록시·분석 도구에서도 요청 주소, 헤더와 본문을 수집하지 않도록 확인하세요. 외부에 노출된 키는 재발급하고 플랫폼 승인을 철회하세요.

방송 연결이 유지되는 동안에는 [Durable Object가 절전 상태에 들어가지 못할 수 있습니다](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/). 진행자별 연결 시도는 현재 방 세션에서 1분에 12회로 제한합니다. 같은 이벤트 ID의 재전송을 구분하기 위해 최근 후원 식별값을 최대 2,000개 보관합니다. 플랫폼이 고유 ID를 제공하지 않으면 재전송을 완벽히 구분할 수 없습니다. 단절 기간의 후원은 소급 보장되지 않으므로 지급·정산은 플랫폼 기록으로 확인하세요.

## 검증과 플랫폼 확장

`pnpm run check`는 인증, 명령어, 금액 계산, 중복, 재접속과 경기 경계를 검사합니다. `pnpm run test:worker`는 로컬 workerd에 별도의 모의 플랫폼을 연결해 OAuth 갱신·철회, WebSocket 업그레이드와 진행자 교체를 확인합니다. `pnpm run test:browser`는 Chromium과 모바일 WebKit에서 공유방 소켓, 로그인 취소, 동시 로그인, 브라우저 저장소와 경기별 명단을 검사합니다. 외부 플랫폼은 테스트 대역을 사용하므로 실제 앱 키나 결제가 필요 없습니다.

실제 계정은 테스트 방에서 QR 참가자 한 명과 채팅 참여 한 명부터 확인합니다. 지원하는 플랫폼은 테스트 알림을 사용하세요. 익명 또는 계정 정보가 없는 테스트 알림은 지급 대상에서 빠집니다.

새 플랫폼은 [플랫폼 목록](../src/broadcast/platforms.ts)에 이름·단위·기본값을 추가합니다. [서버 인터페이스](../src/broadcast/server/types.ts)의 `BroadcastConnection`을 받는 어댑터를 구현하고 [방별 연결 관리 모듈](../src/broadcast/server/room.ts)에 등록합니다. OAuth 방식이면 [인증 레지스트리](../src/broadcast/server/routes.ts)에 제공자를 추가합니다. 어댑터는 검증한 이벤트만 넘기고 [접수 대기열](../src/broadcast/server/entries.ts)과 [명단 정책](../src/broadcast/server/enrollment.ts)을 공유합니다. 브라우저 빌드는 서버 전용 모듈이 포함되면 실패합니다.
