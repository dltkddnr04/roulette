# 개발 환경과 검증

[문서 목록](README.md) · [방송 앱 설정](broadcast.md#운영자-설정) · [시뮬레이션 API](simulation.md)

## 로컬에서 실행하기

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

## 회귀 테스트와 성능 측정

[전체 리팩터링 보고서](refactoring.md)에 기준 커밋, 변경 전후 수치, 저장 호환성과 재현 절차를 정리했습니다. 이전 작업은 [초기 검토 보고서](project-review.md)와 [업스트림 반영 기록](upstream.md)에서 확인할 수 있습니다.

[CI](../.github/workflows/ci.yml)는 PR과 `main` 푸시에서 Node 22.19.0과 26으로 기본 검사와 로컬 Worker 검사를 실행합니다. Node 26에서는 복잡도 상한, Chromium·WebKit 경기, 브라우저 이력 읽기 크기와 배포용 Worker 파일도 검사합니다. CI에는 운영 계정이나 외부 플랫폼 키가 필요 없습니다.

- `pnpm run check`는 파일을 수정하지 않고 Biome 검사, TypeScript 타입 검사, Node 테스트를 차례로 실행합니다. 자동 수정은 `pnpm run lint:fix`로 분리했습니다.
- `pnpm run test:worker`로 로컬 Cloudflare 런타임에서 공유방 진행자 인증, OAuth 갱신·권한 철회, 플랫폼 구독과 진행자 변경 시 연결 해제를 검사합니다. 모의 플랫폼을 사용하므로 계정이나 실제 결제가 필요 없습니다.
- `pnpm run complexity --max 30`은 `src`의 함수별 분기 복잡도를 검사합니다. `pnpm run benchmark:fairness`는 균등 계산, 예약과 이력을 측정하고 `pnpm run benchmark:room`은 공유방의 SQLite 호출, 전송량과 처리 시간을 측정합니다.
- `pnpm run build` 후 `pnpm run benchmark:history --max-rows 128`과 `pnpm run benchmark:headless --advances 30000 --check-reference`로 브라우저의 프로필 전환과 고정 시드의 실제 골인 결과를 검증합니다. `--profile mobile`을 붙이면 모바일 크기의 WebKit에서도 실행합니다.
- `pnpm run benchmark:search`는 네이티브 워커와 직렬 실행에서 실제 경기를 돌려 앞의 일곱 후보를 탈락시키고 여덟 번째 시드로 예약하는지 검사합니다. `--profile mobile`로 WebKit에서도 확인할 수 있습니다.
- `pnpm run benchmark`는 고정 시드로 Box2D를 400단계 실행하고 1,000명 명단을 다시 동기화합니다. 예열 후 5회 중앙값을 출력합니다. 명단 실험은 `fake-indexeddb`를 사용하며 실제 브라우저 저장 속도와 다를 수 있습니다.
- `pnpm run build` 후 `pnpm run benchmark:browser`로 대기 화면과 경기 중 처리 시간을 측정합니다. [렌더링 성능 보고서](performance.md)에 화면별 비교 결과와 원본 빌드의 픽셀을 대조하는 방법이 있습니다.
- `pnpm run benchmark:refresh`는 120Hz 부하를 재현합니다. 고주사율 모니터에서는 `pnpm run benchmark:refresh --headed`로 브라우저의 프레임 간격을 확인할 수 있습니다. Chromium의 합성 횟수도 보려면 `--trace`를 붙입니다. [고주사율 측정 방법과 결과](high-refresh.md)에 지표와 제약을 정리했습니다.
- 브라우저 검사는 프로덕션 빌드와 Wrangler에 포함된 로컬 workerd, 모의 방송 서버를 사용합니다. 포트 8789를 비워 두세요. 첫 실행 전 Chromium과 WebKit 설치가 필요합니다.

```sh
pnpm exec playwright install chromium webkit
pnpm run test:browser
```

## 빌드와 배포

`pnpm run build`는 `dist/`에 소스맵 없이 빌드하고 `dist/.assetsignore`와 `dist/_headers`를 생성합니다. 파일명에 콘텐츠 해시가 있는 스크립트, 스타일, WASM, 이미지에만 1년 브라우저 캐시를 설정합니다. 기존 로컬 파일은 유지하며 Wrangler에는 이번 빌드의 파일만 포함합니다.

HTML이나 웹 매니페스트가 업로드 목록에서 빠진 해시 파일을 참조하면 Parcel 캐시 없이 한 번 다시 빌드합니다. 재시도 후에도 불일치가 남으면 배포를 중단합니다. 다른 정적 서버에서 제공할 때는 `pnpm run build --dist-dir <빈 디렉터리>`로 새 폴더에 빌드하세요.

배포 전에 로컬에서 [Wrangler의 빌드 및 패키징 검사](https://developers.cloudflare.com/workers/wrangler/commands/workers/)를 실행합니다.

```sh
pnpm run build
pnpm run check:bundle
ROOM_WORKER_BUNDLE=.wrangler/ci-bundle/cloudflare.js pnpm run test:worker
```

`pnpm run deploy`는 새로 빌드한 뒤 Cloudflare에 실제 배포합니다. `RoomDurableObject`의 SQLite 마이그레이션은 `wrangler.jsonc`에서 함께 관리합니다.
