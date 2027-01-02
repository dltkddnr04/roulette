# 시뮬레이션 API와 리플레이 호환성

[문서 목록](README.md) · [개발 환경](development.md) · [누적 공정성](fairness.md)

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
