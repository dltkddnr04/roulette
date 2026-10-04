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
- Box2D를 고정 **10 ms** 스텝으로 유지하고 렌더링과 시뮬레이션 시간을 분리
- 시뮬레이션에 영향을 주는 난수를 seeded PRNG로 분리하고, 동일한 빌드/런타임에서 같은 시드의 경기를 재현 가능하게 구성
- `Roulette` / `RoundSession` / `RaceSimulation`으로 라운드 상태와 시뮬레이션 책임을 분리
- 로컬 이미지 기반 **Branding & Sponsors** 기능
- 선택형 누적 공정성과 기록/리플레이 제어 플레인 (`A`, `B+C`, `D`처럼 `+`로 대상을 하나의 추첨 항목으로 묶을 수 있음)
- Cloudflare Workers Static Assets 기반 자체 호스팅
- 입력, 녹화, 에셋 로딩 및 여러 렌더링 예외 처리 강화
- QR로 참가할 수 있는 **Shared Rooms**. 호스트가 방을 만들면 Cloudflare Durable Object가 참가자·라운드 제어를 담당하고, 각 브라우저가 같은 ReplayDescriptor를 로컬에서 실행합니다.

### Shared Rooms

호스트가 Shared room을 만들면 화면에 공개 join URL과 QR이 표시됩니다. 모바일 참가자는 QR을 스캔해 이름을 입력하고, 호스트가 준비한 라운드가 예약된 시각에 각 브라우저에서 로컬 재생됩니다. Durable Object는 room roster, 권한, revision, schedule, 결과만 관리하며 Box2D나 프레임/마블 좌표를 서버에서 실행하거나 전송하지 않습니다. 현재 라운드 중간에 참여한 클라이언트는 진행 중인 물리 상태에 합류하지 않고 다음 라운드를 기다립니다.

## 개발

```sh
pnpm install
pnpm run dev
```

```sh
pnpm run test
pnpm run typecheck
pnpm run build
```

```sh
pnpm run deploy
```

Cloudflare 배포에는 `RoomDurableObject` SQLite migration이 포함되어 있으므로 Wrangler 설정의 Durable Object migration을 함께 관리해야 합니다.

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

이 결과는 주어진 seed와 설정에서 어떤 결과가 나오는지를 검증하지만, 해당 seed가 결과를 보기 전에 공정하게 선택되었다는 것을 증명하지는 않습니다. 신뢰 가능한 추첨에서는 simulation 전에 authority가 seed를 생성하고 확정해야 합니다.

## 참고

결정론적 시뮬레이션과 seeded PRNG 설계에는 [personal-marble-roulette](https://github.com/zc142365/personal-marble-roulette)의 아이디어가 일부 참고되었습니다.

## 라이선스

[MIT License](LICENSE)로 배포됩니다.

원본 프로젝트: [Marble Roulette](https://lazygyu.github.io/roulette/) by [LazyGyu](https://github.com/lazygyu)
