# Clear Brain

**덜어낼수록 똑똑해지는 로컬 AI 세컨드 브레인**

기록은 내 컴퓨터의 일반 파일로 저장하고, 정리와 검색은 클로드(Claude Code)가 맡습니다.
AI가 짐작한 값은 `[AI 추정]`, 내가 승인한 값은 `[확정]`으로 나누어 보여 줍니다.

> 검증 환경: Windows + Node.js 20 이상 + Claude Code. 다른 환경에서는 시험하지 않았습니다.
> 있는 그대로(AS-IS) 제공하는 오픈소스이며 보증이 없습니다. 중요한 자료는 따로 백업하세요.

## 5분 시작 가이드

### 1. 준비하기

1. [Node.js](https://nodejs.org/ko)에서 LTS 버전을 설치합니다.
2. [Claude Code](https://code.claude.com/docs)를 설치하고 로그인합니다.
3. 이 프로젝트를 내려받아 `C:/clear-brain`처럼 **동기화되지 않는 폴더**에 풉니다.
   OneDrive, 구글 드라이브, 바탕 화면(OneDrive가 동기화하는 경우)은 파일이 충돌할 수 있어 피하세요.

### 2. 시작하기

클로드에서 이 폴더를 열고 입력합니다.

```
/cb-init
```

클로드가 사용 목적을 묻고, 승인한 내용으로만 설정을 만듭니다.

### 3. 매일 쓰기

| 하고 싶은 일 | 명령 | 말로 해도 됩니다 |
|---|---|---|
| 새 파일 정리, 대화 저장 | `/cb-sync` | "새 파일 정리해줘", "이 대화 저장해줘" |
| 기록에서 답 찾기 | `/cb-ask` | "그때 계약 금액 얼마로 정했지?" |
| 주간 대청소와 백업 | `/cb-prune` | "대청소 해줘" |
| 한눈에 보고 승인하기 | | "대시보드 열어줘", "대시보드 꺼줘" |

정리할 파일은 `brain/files/`에 넣으세요. 대시보드는 터미널에서도 열 수 있습니다.

```
node system/tools/brain-cli.mjs dashboard
```

대시보드는 이 컴퓨터에서만 열리며 인터넷에 공개되지 않습니다.

### 4. 컴퓨터를 켤 때 클로드도 열기 (선택)

1. 시작 메뉴에서 Claude를 찾아 바탕 화면으로 끌어 바로가기를 만듭니다.
2. `Win + R`을 누르고 `shell:startup`을 입력합니다.
3. 열린 폴더에 바로가기를 옮깁니다.

## 꼭 알아 두세요

- 개인 기록(`brain/`, `output/`, 백업, 승인 기록)은 `.gitignore`가 git 업로드에서 뺍니다.
  GitHub 웹 화면에 파일을 끌어다 놓거나 폴더를 압축해 보내면 이 보호가 적용되지 않습니다.
- 클로드에게 질문하면 답변에 필요한 기록이 Claude 서비스로 전송됩니다.
- 비밀번호나 계좌번호 같은 민감 정보는 저장하지 마세요. 자동 감지가 모든 경우를 잡지는 못합니다.
- 문제가 생기면 `node system/tools/brain-cli.mjs doctor`로 진단하세요.

## 검색 엔진 추가하기

1. `system/tools/search/`에 `my-engine.mjs`처럼 영어 소문자, 숫자, `-`로 된 파일을 만듭니다.
2. `export function search({ query, filters, limit, documents, confirmed })`를 작성합니다. `async`도 됩니다.
3. `filters`에는 `project`, `tag`, `confirmed`가 들어올 수 있습니다. 엔진이 직접 적용해야 합니다.
4. `documents`는 이미 읽어 둔 문서 목록입니다. 파일을 다시 읽을 필요가 없습니다.
5. `../core.mjs`의 `makeSearchResult(doc, confirmed, score, snippet)`로 결과를 만듭니다.
6. 점수가 높은 순서로 정렬한 배열을 최대 `limit`개 반환합니다.
7. 맞는 문서가 없으면 억지로 채우지 말고 빈 배열을 반환합니다.
8. `export const info = { label, description }`을 넣으면 대시보드에 이름과 설명이 나옵니다.
9. 대시보드의 "검색 엔진" 탭에서 기존 엔진과 비교한 뒤 선택합니다.
10. `node system/tools/brain-cli.mjs verify`가 모두 통과하는지 확인합니다.

## 라이선스

[MIT](LICENSE)
