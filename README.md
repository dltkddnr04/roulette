# Marble Roulette

[lazygyu/roulette](https://github.com/lazygyu/roulette)를 기반으로 한 Marble Roulette 포크입니다.

원본의 디자인과 사용 방식은 그대로 유지하면서 광고·추적을 제거하고, 고해상도/고주사율 환경에 맞게 렌더링과 시뮬레이션을 개선하고, 자체 호스팅과 로컬 Sponsor 기능을 추가했습니다.

## 왜 만들었나요?

군교회에서 예배 후 점심식사 설거지 담당자를 뽑기 위해 Marble Roulette를 사용하던 중 하필 암호화폐 광고가 나타났습니다.

그 자리에서 “상욱 형제, 이 광고 뭡니까? 혹시 상욱 형제가 돈 받은 것은 아니죠?”라는 농담을 전 교인 앞에서 듣고, 그날 광고를 제거하려고 급하게 포크했습니다.

처음 목적은 정말 광고 제거뿐이었습니다. 그런데 기왕 행사용으로 계속 쓸 거라면 화질도 올려보자는 생각이 들었고, 움직임과 시뮬레이션도 손보기 시작했고, Sponsor 기능까지 추가하게 됐습니다.

### 누적 공정성은 왜 만들었나요?

이 포크를 실제로 군교회 식기조 추첨에 사용하다 보니 또 다른 문제가 생겼습니다. 제가 속한 중대가 정말 우연히도 약 3개월 동안 한 번도 식기조에 걸리지 않았고, 다른 중대 인원들은 “저 중대는 방송부 부장이 소속돼 있어서 그런지 계속 안 걸리네. 부장이 설거지하기 싫어서 조작하는 것 아니냐?”고 자주 농담하곤 했습니다.

하지만 실제로는 아무런 조작도 하지 않았습니다. 완전히 무작위로 추첨했는데도 결과가 오랫동안 한쪽으로 치우친 것이었습니다.

그래서 반대로 생각했습니다. **완전히 무작위인 추첨이 항상 공평한 결과를 만드는 것은 아니라면, 차라리 모두가 공평하게 한 번씩 걸리도록 조작하자.** 특정 사람을 피하게 만드는 조작이 아니라, 이전 추첨 결과를 기억하고 장기적인 쏠림을 줄이는 방향으로 추첨에 개입하는 것입니다.

그 생각에서 **누적 공정성(Cumulative Fairness)** 기능이 시작됐습니다.

## 주요 변경점

- 상업 광고, 외부 광고/키워드 API, 추적 및 분석 코드 제거
- DPR-aware 렌더링과 **Performance 0.5x / Native 1x** 화질 모드
- 고주사율 디스플레이를 위한 렌더 보간과 주사율 독립적인 카메라 움직임
- 맵 전체가 보이도록 크기를 조절하는 미니맵과 당첨 순위 근처의 두 구슬을 함께 따라가는 카메라
- 한국어·영어·일본어와 브라우저 언어 자동 선택. 하단의 언어 설정은 같은 브라우저에 저장됩니다.
- Box2D를 고정 **10 ms** 스텝으로 유지하고 렌더링과 시뮬레이션 시간을 분리
- 시뮬레이션에 영향을 주는 난수를 seeded PRNG로 분리하고, 동일한 빌드/런타임에서 같은 시드의 경기를 재현 가능하게 구성
- `Roulette` / `RoundSession` / `RaceSimulation`으로 라운드 상태와 시뮬레이션 책임을 분리
- 로컬 이미지 기반 **Branding & Sponsors** 기능
- 선택형 누적 공정성과 기록/리플레이 제어 플레인 (`A`, `B+C`, `D`처럼 `+`로 대상을 하나의 추첨 항목으로 묶을 수 있음)
- Cloudflare Workers Static Assets 기반 자체 호스팅
- 입력, 녹화, 에셋 로딩 및 여러 렌더링 예외 처리 강화
- QR·입장 코드·방송 채팅·후원으로 함께 참가하는 **공유방**. 경기 중 접수를 다음 경기에 반영하거나 잠시 닫을 수 있습니다.

### Shared Rooms

**설정 → 공유 → 공유방**을 켜면 진행자가 방을 만듭니다. 참가자는 QR을 스캔하거나 입장 코드를 입력한 뒤 이름을 정합니다. 진행자는 **방송 연동**에서 Twitch나 치지직 계정을 연결하거나 투네이션 통합 알림창 URL을 입력할 수 있습니다. [플랫폼별 앱 등록과 후원 설정](docs/broadcast.md)을 참고하세요.

경기 준비가 시작되면 현재 명단과 구슬 수가 확정됩니다. **다음 경기에 반영**을 선택하면 늦게 입장한 참가자는 진행 중인 경기를 관전하고 다음 경기부터 참가합니다. **접수 일시 중지**를 선택하면 종료·취소까지 QR·채팅·후원으로 들어온 신규 참여를 받지 않습니다. 기존 참가자의 재접속은 유지됩니다. QR·코드만 따로 닫을 수도 있습니다.

Cloudflare Durable Object가 방의 권한, 명단, 시작 시각과 결과를 관리합니다. 각 브라우저가 같은 리플레이를 실행하므로 서버에서 Box2D를 실행하거나 매 프레임 구슬 좌표를 전송하지 않습니다. 관전자는 진행자와 동기화할 수 없으면 다음 경기를 기다립니다.

공유방 프로토콜 5에서는 방 서버가 방송 계정의 토큰을 교환·갱신하고 플랫폼 연결과 구슬 지급을 처리합니다. 게임 브라우저는 공유방 소켓 하나로 연동을 제어하고 명단을 받습니다. 이전 버전의 저장된 방과 리플레이는 그대로 읽습니다. 버전 오류가 나타나면 진행자와 참가자 모두 새로고침해 주세요.

## 입력과 기록

- 경기 중 순위는 고정 장애물을 돌아 결승선까지 가는 거리를 추정해 표시합니다. 실제 골인 순서로 당첨자를 확정합니다.
- 쉼표나 줄바꿈으로 참가자를 구분합니다. `가온/2*3`은 가중치 2인 구슬 3개를 뜻합니다. 가중치와 개수는 양의 정수이며 합계는 구슬 1,000개까지입니다. 잘못된 입력은 그대로 표시하며 수정할 때까지 시작할 수 없습니다.
- 누적 균등은 한 번에 한 순위를 지원합니다. 참가자와 추첨 기록이 40개를 넘으면 검색과 페이지 이동을 사용할 수 있습니다. 전체 기록은 상세 모드에서 확인하고 내보낼 수 있습니다.
- 누적 균등 기록과 후원 이미지는 해당 브라우저에 저장됩니다. 브라우저 데이터를 지우기 전에 중요한 기록을 내보내 두세요. 가져온 기록은 새 프로필에 저장됩니다.
- 자동 녹화를 켜면 추첨 종료 후 녹화 파일을 내려받습니다. 브라우저에서 녹화가 지원되지 않아도 추첨은 계속됩니다.

## 로드맵

- **개발 중** · [SOOP(숲) 채팅·후원 연동](docs/soop-direct.md)은 실험 단계이며 현재 배포 빌드에는 포함되지 않습니다.

## 개발

Node.js 22.19 이상과 `pnpm@10.34.2`를 사용합니다. 기본 화면은 Parcel 개발 서버에서 확인할 수 있습니다.

```sh
pnpm install --frozen-lockfile
pnpm run dev
```

공유방과 WebSocket까지 확인하려면 프로덕션 빌드 후 로컬 Wrangler 서버를 실행합니다. 프런트엔드를 수정하면 다시 빌드합니다.

```sh
pnpm run build
pnpm exec wrangler dev --local
```

### 검증

[프로젝트 검토 보고서](docs/project-review.md)에서 초기 최적화의 측정 조건과 결과를, [업스트림 반영 기록](docs/upstream.md)에서 이후 반영한 변경과 리플레이 호환성 검사를 확인할 수 있습니다.

- `pnpm run check`는 파일을 수정하지 않고 Biome 검사, TypeScript 타입 검사, Node 테스트를 차례로 실행합니다. 자동 수정은 `pnpm run lint:fix`로 분리했습니다.
- `pnpm run test:worker`로 로컬 Cloudflare 런타임에서 공유방 진행자 인증, OAuth 갱신·권한 철회, 플랫폼 구독과 진행자 변경 시 연결 해제를 검사합니다. 모의 플랫폼을 사용하므로 계정이나 실제 결제가 필요 없습니다.
- `pnpm run benchmark`는 고정 시드로 Box2D를 400단계 실행하고 1,000명 명단을 다시 동기화합니다. 예열 후 5회 중앙값을 출력합니다. 명단 실험은 `fake-indexeddb`를 사용하며 실제 브라우저 저장 속도와 다를 수 있습니다.
- `pnpm run build` 후 `pnpm run benchmark:browser`로 대기 화면과 경기 중 처리 시간을 측정합니다. [렌더링 성능 보고서](docs/performance.md)에 화면별 비교 결과와 원본 빌드의 픽셀을 대조하는 방법이 있습니다.
- `pnpm run benchmark:refresh`는 120Hz 부하를 재현합니다. 고주사율 모니터에서는 `pnpm run benchmark:refresh --headed`로 브라우저의 프레임 간격을 확인할 수 있습니다. Chromium의 합성 횟수도 보려면 `--trace`를 붙입니다. [고주사율 측정 방법과 결과](docs/high-refresh.md)에 지표와 제약을 정리했습니다.
- 브라우저 검사는 프로덕션 빌드와 Wrangler에 포함된 로컬 workerd, 모의 방송 서버를 사용합니다. 포트 8789를 비워 두세요. 첫 실행 전 Chromium과 WebKit 설치가 필요합니다.

```sh
pnpm exec playwright install chromium webkit
pnpm run test:browser
```

### 빌드와 배포

`pnpm run build`는 `dist/`에 소스맵 없이 빌드하고 `dist/.assetsignore`와 `dist/_headers`를 생성합니다. 파일명에 콘텐츠 해시가 있는 스크립트, 스타일, WASM, 이미지에만 1년 브라우저 캐시를 설정합니다. 기존 로컬 파일은 유지하며 Wrangler에는 이번 빌드의 파일만 포함합니다.

HTML이나 웹 매니페스트가 업로드 목록에서 빠진 해시 파일을 참조하면 Parcel 캐시 없이 한 번 다시 빌드합니다. 재시도 후에도 불일치가 남으면 배포를 중단합니다. 다른 정적 서버에서 제공할 때는 `pnpm run build --dist-dir <빈 디렉터리>`로 새 폴더에 빌드하세요.

배포 전에 로컬에서 [Wrangler의 빌드 및 패키징 검사](https://developers.cloudflare.com/workers/wrangler/commands/workers/)를 실행합니다.

```sh
pnpm run build
pnpm exec wrangler deploy --dry-run
```

`pnpm run deploy`는 새로 빌드한 뒤 Cloudflare에 실제 배포합니다. `RoomDurableObject`의 SQLite 마이그레이션은 `wrangler.jsonc`에서 함께 관리합니다.

### Public simulation API

`window.roulette.simulation`은 ReplayDescriptor를 렌더링 없이 검증·미리보기·테스트·벤치마크·외부 연동에 사용할 수 있습니다.

```js
const replay = roulette.exportReplay();
const result = await roulette.simulation.preview({
  ...replay,
  seed: 123456,
});
console.log(result.winners);
```

리플레이 파일 형식은 `version: 1`입니다. 새 추첨은 `rulesetVersion: 2`를 사용해 파괴되는 장애물의 모든 접촉을 확인합니다. 이전 파일에서 `rulesetVersion`이 없거나 1이면 첫 번째 접촉만 확인하던 규칙으로 재생합니다. 같은 시드라도 물리 규칙에 따라 결과가 달라질 수 있으므로 내보낸 필드를 모두 보존하세요.

이 결과는 주어진 seed와 설정에서 어떤 결과가 나오는지를 검증하지만, 해당 seed가 결과를 보기 전에 공정하게 선택되었다는 것을 증명하지는 않습니다. 신뢰 가능한 추첨에서는 simulation 전에 authority가 seed를 생성하고 확정해야 합니다.

## 참고

결정론적 시뮬레이션과 seeded PRNG 설계에는 [personal-marble-roulette](https://github.com/zc142365/personal-marble-roulette)의 아이디어가 일부 참고되었습니다.

## 라이선스

[MIT License](LICENSE)로 배포됩니다.

원본은 [LazyGyu](https://github.com/lazygyu)의 [Marble Roulette](https://lazygyu.github.io/roulette/)입니다. 원본 저작자의 [명칭 사용 안내](https://github.com/lazygyu/roulette/blob/03bf3d6241b9bde32c34df96532dc6c599977e65/README.md#trademark)도 참고하세요.
