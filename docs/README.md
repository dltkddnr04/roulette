# 마블룰렛 문서

[프로젝트 소개와 참가자 입력법](../README.md) · [변경 이력](../CHANGELOG.md)

## 경기 진행

| 하려는 일 | 안내 |
| --- | --- |
| 방송 계정을 연결하고 QR 참가자와 함께 추첨하기 | [방송 연동, 명단 관리와 구슬 배정](broadcast.md) |
| 어떤 플랫폼에서 채팅과 후원을 받을 수 있는지 확인하기 | [운영 지원 현황과 실험 단계의 기능](platform-support.md) |
| 이전 결과를 반영해 추첨하고 중단된 경기를 복구하기 | [누적 균등 추첨의 기준과 복구](fairness.md) |

## 개발과 운영

- [로컬 실행, CI 검사, 성능 측정과 Cloudflare 배포](development.md)
- [방송 플랫폼 앱 등록과 비밀 설정](broadcast.md#운영자-설정)
- [시뮬레이션 API와 리플레이 호환성](simulation.md)
- [공유방 시작과 늦게 접속한 관전자의 동기화](room-start.md)

## 측정과 변경 기록

측정값은 문서에 기록된 버전과 환경을 기준으로 합니다. 실험 브랜치의 결과는 운영 지원 범위와 다를 수 있습니다.

- 화면 성능 · [렌더링 최적화](performance.md) · [고주사율 측정](high-refresh.md)
- 코드 구조 · [초기 검토](project-review.md) · [리팩터링 검증](refactoring.md) · [업스트림 반영](upstream.md)
- 방송 연동 · [SOOP 기술 검토](soop-direct.md) · [브라우저와 서버의 동시 수신 실험](https://github.com/dltkddnr04/roulette/blob/7c0724c/docs/hybrid-broadcast.md)
