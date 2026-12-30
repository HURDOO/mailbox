# mailbox 작업 규칙

- 작게 유지한다. 의존성, 화면, 요청되지 않은 기능을 넣지 않는다.
- 열쇠와 글을 코드, 기록, 오류, 명령 출력에 남기지 않는다. 시험에는 그 자리에서 만든 시험용 열쇠만 쓴다.
- `cli/mailbox new-key`는 owner만 실행한다. 열쇠가 화면에 나온다. 시험에서는 임시 `HOME`을 쓴다.
- API를 바꾸면 `README.md`와 `docs/bots.md`도 함께 고친다. `docs/bots.md`의 초인종 반복문은 시험이 그대로 꺼내 돌린다.
- owner 화면(`server/public/`)은 보기 전용이다. 글은 `textContent`로만 그리고, 초인종 주소와 열쇠는 응답에 넣지 않는다.
- 표 구조를 바꾸면 이미 쌓인 `/data` 자료를 옮기는 방법을 먼저 정한다.
- 검증은 `npm test`. 배포는 `deploy-project` 스킬을 따른다.
