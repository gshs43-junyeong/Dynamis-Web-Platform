# ⚙️ Dynamis Web Platform - 경남과학고등학교 학술 동아리 웹 플랫폼

<div align="center">
  <br>

  <p align="center">
    <strong>"공학적인 원리를 깨닫고 이를 활용하여 깊은 생각과 탐구를 통해 답을 찾고자 하는 집단"</strong>
  </p>

 (https://img.shields.io/badge/Language-HTML5%20%2F%20CSS3%20%2F%20Vanilla%20JS-F05340?style=flat-square)](https://github.com)
 ![Vite](https://img.shields.io/badge/Bundler-Vite-646CFF?style=flat-square&logo=vite)
 ![Firebase](https://img.shields.io/badge/Database-Firebase%20Firestore-FFCA28?style=flat-square&logo=firebase)
 ![App Check](https://img.shields.io/badge/Security-App%20Check%20reCAPTCHA%20v3-4285F4?style=flat-square&logo=google)
 ![License](https://img.shields.io/badge/License-Apache%202.0-blue?style=flat-square)
</div>

---

## 💡 동아리 정체성 및 비전 (Identity & Vision)

**디나미스(Dynamis)**는 경남과학고등학교 제42기 때 결성된 학술 소통의 중심지입니다. 우리는 단순한 이론의 주입식 습득을 거부하며, 수학과 기계공학의 유기적인 결합을 기반으로 실질적인 문제 해결 과정을 탐구하고 이를 웹 기술을 통해 안전한 플랫폼으로 실현합니다.

---

> **현재 운영 상태 (v1.0.1~): 관리자 전용 모드**
> 학교 측 교내 로그인 서비스 중단 안내에 따라 **관리자 외 로그인·회원가입과 모든 쓰기(글·댓글·좋아요·FAQ 질문 등)가 중단**되어 있습니다. 공지·이벤트·FAQ·부원 소개 **열람과 첨부파일 다운로드는 로그인 없이 누구나** 가능합니다. 서버 이전(예정: 내년 1월 Cloudflare)과 함께 보안을 다시 정비한 뒤 해제할 예정입니다.
> 해제 방법: `firebase.rules`의 `adminOnlyMode()`가 `false`를 돌려주게 바꾸고 규칙을 배포 + `src/js/sitemode.js`의 `ADMIN_ONLY_MODE`를 `false`로 바꾸고 재배포(로그인·회원가입 화면의 안내 문구와 회원가입 버튼의 `disabled`도 함께 되돌릴 것).

## 🛠️ 핵심 기능 (Core Features)

1. **정적 SPA 라우팅:** `vercel.json`의 rewrite가 모든 경로를 `index.html`로 넘겨주므로, `/notice` 같은 하위 경로에서 새로고침해도 화면이 파손되지 않습니다. (GitHub Pages 시절 쓰던 `404.html` 리다이렉트 우회는 Vercel로 옮기면서 불필요해져 제거했습니다.)
2. **홈 실시간 현황 대시보드:** 부원 수·누적 공지·진행 중 이벤트·등록된 질문을 카운트업 애니메이션으로 보여주고, 최근 공지·마감 임박 이벤트·최신 질문을 미리보기로 노출합니다. 각 항목은 이미 구독 중인 데이터를 재사용할 뿐이라 추가 Firestore 읽기가 발생하지 않습니다.
3. **통합 검색 (⌘K / Ctrl+K):** 공지·이벤트·FAQ·부원·페이지를 한 화면에서 검색하는 커맨드 팔레트입니다. 검색어 하이라이트와 키보드 내비게이션(↑↓/Enter/Esc)을 지원하며, 역시 로컬 메모리 상의 데이터만 조회합니다.
4. **서버 강제 일일 트래픽 한도:** Firestore 보안 규칙이 `getAfter()`로 "본문 쓰기와 카운터 증가가 같은 배치에서 정확히 일어났는지"를 검증하여, 클라이언트가 카운터 증가만 생략해 한도를 우회하는 경로를 원천 차단합니다. 부원별 일일 공지 5회·이벤트 5회·댓글 10회·FAQ 질문 1회·첨부파일 업로드 2MB로 제한됩니다(관리자는 일일 한도에서 제외).
5. **다계층 첨부파일 방어:** 파일당 크기 상한과 첨부 합계 용량 상한을 클라이언트·서버 양쪽에서 검증하고, 다운로드 시 `data:` 스킴 화이트리스트로 저장형 XSS를 차단합니다. 확장자 허용 목록과 능동 콘텐츠 MIME 차단은 관리자 계정도 예외 없이 적용됩니다. 첨부 다운로드는 로그인 없이 가능합니다.
   - **부원:** 파일당 500KB, 글 1건당 합계 약 900KB(본문 문서 안에 인라인 저장), 하루 2MB.
   - **관리자(분할 저장, v1.0.1~):** 파일당 **10MB**, 글 1건당 합계 **20MB**. Blaze 요금제(Firebase Storage) 없이 Spark 요금제 안에서 큰 파일을 담기 위해, 파일 원본 바이트를 약 900KB 조각으로 잘라 `<글>/chunks/{fileId}_{i}` 문서들에 나눠 저장합니다(`src/js/attachments.js`). 조각 쓰기는 규칙에서 관리자만 허용하고, 이벤트 조각의 열람 범위는 본문과 똑같이 마감 시각으로 묶입니다. 조각은 다운로드하거나 "이미지 보기"를 누를 때만 읽으므로(1조각짜리 이미지만 자동 미리보기) 월 전송량(10GiB)을 아낍니다.
6. **이벤트(행사) 관리 및 시계 오차 감지:** 마감 기한을 지정하면 실시간 카운트다운이 표시되고, 마감 후에는 서버가 `request.time` 기준으로 열람을 최종 차단합니다. 기기와 서버 시계가 어긋나면 경고 배너로 안내합니다.
7. **부원 소개 및 좋아요:** 이름·기수·등급·소개글은 로그인 없이도 열람할 수 있도록 공개 프로필(`memberProfiles`)로 분리되어 있으며, 경고 이력·로그인 아이디 등 민감 정보가 담긴 원본 계정 문서(`users`)는 본인과 관리자만 읽을 수 있습니다. 아직 승인되지 않은 계정은 공개 프로필이 생성되지 않아 명부에 노출되지 않습니다. 공지·이벤트·FAQ·부원 소개에는 좋아요(하트) 위젯이 붙습니다.
8. **안 읽은 글 표시:** 마지막 방문 시각을 브라우저에만 저장해 새로 올라온 글에 NEW 표시와 네비게이션 카운트 뱃지를 띄웁니다. 서버로 나가는 요청은 없습니다.
9. **관리자 콘솔:** 등급 변경·경고 부여·강제 탈퇴를 지원합니다. 실제 쓰기 권한은 보안 규칙이 요청자 본인의 `users/{uid}` 문서를 직접 읽어 `role` 필드로 판정하므로, 등급 변경은 화면 표시가 아니라 **서버 권한 자체**를 바꾸는 조치입니다(자세한 내용은 `관리자 계정 가이드.md`).
10. **App Check & Google reCAPTCHA v3 연동:** 외부 비인가 프로그램(Python Request, cURL 등)을 통한 Firestore 데이터베이스 위변조 및 탈취 행위를 Google 보안 서버 인증 토큰을 통해 원천 무력화합니다.
11. **연쇄적 개인정보 파기 영구 삭제:** 대한민국 개인정보보호법에 준거하여 사용자가 '탈퇴' 시 본인의 계정은 물론 그동안 작성했던 공지사항·이벤트·댓글·공개 프로필을 일괄 배치(Batch)로 흔적 없이 삭제 처리합니다.
12. **읽기 증폭 방어(DDoS 캐싱 계층):** 공지·이벤트·FAQ·부원 목록은 브라우저가 Firestore를 직접 구독하지 않고, Vercel 서버리스 함수(`api/list-*.js`)가 **L1 메모리 → L2 Upstash Redis → L3 Firestore** 3단으로 캐싱해 둔 결과를 내려줍니다. 계정 하나로 짧은 시간에 요청을 반복해도 캐시 유효 기간(TTL) 안에서는 Firestore에 최대 1번만 실제 요청이 가므로, 방문자 수·요청 빈도와 무관하게 origin 비용에 상한이 생깁니다. 대신 최대 TTL(30~60초)만큼 최신 글 반영이 지연될 수 있습니다. 필요한 환경 변수는 아래 [환경 변수](#환경-변수-environment-variables-vercel) 참고.
13. **요청 볼륨 제한(2단 rate limiter):** `middleware.js`가 `/api/*` 요청을 **IP당 10초에 100건**, **전역으로 10초에 600건** 두 층위로 제한합니다. IP당 제한만으로는 **여러 기기·IP에서 동시에 들어오는 분산 요청**(예: 링크 하나가 단톡방에 퍼져 수십 명의 브라우저가 동시에 요청하는 상황)을 막지 못하므로, 전역 카운터가 그 경로를 함께 막습니다.
14. **캐시 장애 시 fail-closed:** Redis가 죽거나 요청 한도가 소진되면, 예전에는 "캐시 미스"로 취급해 모든 요청을 Firestore로 흘려보냈습니다(방어가 가장 필요한 순간에 방어가 꺼지는 구조). 지금은 Redis 실패를 캐시 미스와 구분해서, Firestore로 가는 대신 **메모리에 남은 직전 데이터를 최대 10분간 그대로 제공**합니다. 목록이 조금 낡는 대신 데이터베이스 할당량이 소진되어 사이트 전체가 멈추는 상황을 막습니다.

---

## 📂 디렉토리 구조 (Directory Structure)

```
Dynamis-Web-Platform/
├── api/                           # Vercel 서버리스 함수 — 클라이언트가 아닌 여기서 배포
│   ├── _lib/
│   │   ├── admin.js               # Firebase Admin SDK 초기화 (서비스 계정, 보안 규칙 우회)
│   │   ├── cache.js               # Upstash Redis 래퍼 (miss와 error를 구분해 반환)
│   │   └── cachedList.js          # L1 메모리 → L2 Redis → L3 Firestore 3단 캐시 핸들러
│   ├── list-notices.js            # /api/list-notices  (컬렉션명은 코드에 고정, 파라미터로 안 받음)
│   ├── list-events.js             # /api/list-events
│   ├── list-faqs.js               # /api/list-faqs
│   └── list-members.js            # /api/list-members  (memberProfiles)
├── public/
│   ├── logo.png                  # 동아리 공식 심벌 로고
│   ├── figure1.png               # 수학 및 기계공학 학술 도해
│   ├── figure2.png               # 기계공학 메커니즘 도해
│   └── .nojekyll                 # GitHub Pages의 Jekyll 정적 빌드 필터링 무력화 파일
├── src/
│   ├── partials/                 # index.html이 <!-- include: ... --> 로 불러오는 섹션별 HTML 조각
│   │   ├── header.html / mobile-nav.html / footer.html
│   │   ├── home.html, home-dashboard.html      # 홈 소개 + 실시간 현황 대시보드
│   │   ├── notice.html, notice-modal.html      # 공지사항
│   │   ├── event.html, event-modal.html        # 이벤트(행사) + 마감 타이머
│   │   ├── faq.html, faq-modal.html            # FAQ
│   │   ├── members.html                        # 부원 소개
│   │   ├── login.html, signup.html, signup-preview-modal.html, mypage.html
│   │   ├── admin.html                          # 관리자 콘솔
│   │   ├── search-modal.html                   # 통합 검색(⌘K) 팔레트
│   │   ├── privacy.html, guidelines.html
│   │   └── orb-init-script.html
│   ├── css/
│   │   ├── style.css             # partials/*.css를 불러 모으는 진입점
│   │   └── partials/             # 레이아웃/컴포넌트별로 분리된 스타일시트
│   └── js/
│       ├── app.js                # 진입점 — 모듈 초기화 및 인라인 핸들러용 전역(window) 바인딩
│       ├── firebase-config.js    # Firebase SDK 초기화 및 App Check(Google reCAPTCHA v3) 연동
│       ├── router.js             # SPA 라우팅 및 로그인 조건부 리다이렉트
│       ├── state.js              # 로그인 세션 상태(live binding)
│       ├── session.js            # 로그인 상태 변화에 따른 화면 전반 UI 갱신
│       ├── auth.js               # Google/GitHub 로그인, 회원가입, 연쇄 탈퇴
│       ├── sitemode.js           # 관리자 전용 운영 모드 스위치(화면용 — 실제 차단은 규칙의 adminOnlyMode())
│       ├── attachments.js        # 첨부 준비·업로드(관리자 분할 저장 포함)·다운로드·미리보기·삭제
│       ├── notice.js / event.js / faq.js / members.js / admin.js  # 각 탭 기능
│       ├── traffic.js            # 일일 트래픽 카운터 (서버 규칙과 짝을 이루는 배치 쓰기)
│       ├── likes.js              # 좋아요(하트) 위젯 (공지/이벤트/FAQ/부원 공용)
│       ├── clock.js              # 기기-서버 시계 오차 측정 및 경고 배너
│       ├── dashboard.js          # 홈 실시간 현황 대시보드
│       ├── search.js             # 통합 검색(⌘K / Ctrl+K) 커맨드 팔레트
│       ├── unread.js             # 마지막 방문 이후 새 글 NEW 표시 (로컬 저장, 서버 요청 없음)
│       ├── listCache.js          # api/list-*를 주기적으로 폴링하는 공용 헬퍼 (onSnapshot 대체)
│       ├── bus.js                # 모듈 간 이벤트 버스 (추가 Firestore 읽기 없이 데이터 재사용)
│       ├── scrollui.js           # 읽기 진행 바 + 맨 위로 버튼
│       ├── reveal.js             # 스크롤 시 카드 등장 애니메이션
│       ├── puzzle.js             # 푸터 히든 이스터에그 진입점
│       └── utils.js              # 공용 포맷팅/이스케이프/검증 유틸
├── index.html                    # <!-- include --> 마커만 남은 단일 진입 HTML
├── firebase.json                 # Firestore 규칙 경로 및 로컬 에뮬레이터 설정
├── firebase.rules                # Firestore 보안 규칙 — 쓰기 권한·일일 한도·사칭 방지를 서버에서 강제
├── test/
│   └── rules.test.mjs            # 보안 규칙 회귀 테스트 (에뮬레이터에 실제 공격 시나리오를 던져 검증)
├── .gitignore
├── package.json                  # 빌드 스크립트 및 디펜던시 정의 메타 데이터 파일
├── vite.config.js                # <!-- include --> 치환 플러그인 및 빌드 설정
└── vercel.json                   # Vercel 배포 시 SPA 라우팅 재작성 및 보안 헤더(CSP 등) 설정
```

---

## 🚀 구동 및 빌드 방식 (How to Run)

로컬 개발 환경 구축과 릴리즈용 정적 리소스 생성, 그리고 배포 방식에 대한 구동 명령어는 다음과 같습니다.

### 1. 개발 전제 조건 (Prerequisites)
- 컴퓨터에 Node.js LTS 버전이 설치되어 있어야 합니다.

### 2. 패키지 설치
프로젝트 루트 폴더로 이동한 뒤, 터미널을 열고 모든 필요 의존 패키지(Vite, Firebase, `api/`가 쓰는 Firebase Admin SDK·Upstash Redis 클라이언트)를 안전하게 설치합니다.
```bash
npm install
```

### 3. 로컬 개발 서버 구동 (Local Dev Run)
Vite가 제공하는 초고속 핫 모듈 리로딩(HMR) 로컬 개발 서버를 가동합니다. 소스코드를 수정하면 브라우저에 즉시 실시간 반영됩니다.
```bash
npm run dev
```
- 서버 기동이 성공하면 터미널에 출력되는 `http://localhost:5173` 경로를 통해 브라우저에서 동아리 사이트를 실시간으로 제어할 수 있습니다.

### 4. 배포용 정적 리소스 컴파일 (Production Build)
웹 브라우저가 고속으로 다운로드 및 렌더링할 수 있도록 코드 축소(Minify), 정적 경로 보정, 트리 쉐이킹(Tree-shaking) 및 캐싱 최적화 가공이 포함된 배포용 결과물을 추출합니다.
```bash
npm run build
```
- 빌드가 성공적으로 완료되면 루트 디렉토리에 **`dist/`** 폴더가 생성됩니다. 이 폴더 안에 들어가는 `index.html`, `.nojekyll`, 그리고 에셋 파일들 전체가 Vercel(`vercel.json` 설정 포함) 호스팅 서버로 전달됩니다.

### 5. 보안 규칙 회귀 테스트 (Security Rules Test)
`firebase.rules`를 수정했다면 배포 전에 반드시 이 테스트를 돌리세요. 실제 공격 시나리오(작성자 사칭, 일일 한도 우회, 첨부 정책 우회 등)를 로컬 Firestore 에뮬레이터에 그대로 던져서 **막혀야 할 것이 막히는지**와 **정상 동작이 깨지지 않았는지**를 함께 검증합니다.

```bash
npm i --no-save firebase-tools @firebase/rules-unit-testing firebase   # 최초 1회 (Java 필요)
npm run test:rules
```
- 테스트 본체는 `test/rules.test.mjs`(관리자 전용 모드를 끈 평상시 규칙)와 `test/rules.adminonly.test.mjs`(관리자 전용 모드 + 분할 첨부 조각 규칙)이며, 배포 번들과 무관하므로 위 패키지는 `--no-save`로만 설치합니다(운영 의존성에 포함시키지 않기 위함).
- 규칙은 조건을 함수 안쪽에 두느냐 top-level에 두느냐에 따라 평가 결과가 달라지는 사례가 실제로 있었습니다. "고쳤다고 생각했는데 안 고쳐진" 상황을 잡아내는 것이 이 테스트의 목적입니다.

---

## 🔑 환경 변수 (Environment Variables, Vercel)

로컬 `npm run dev`에는 필요 없습니다(에뮬레이터/직접 조회로 동작). **실제 배포(Vercel)에서만** 아래 값들을 프로젝트 Settings → Environment Variables에 등록해야 합니다. 하나라도 비어 있으면 그 기능만 안전한 방향(차단 또는 캐시 없이 직접 조회)으로 폴백하고, 사이트 전체가 죽지는 않습니다.

| 변수 | 용도 | 값을 구하는 곳 |
|---|---|---|
| `FIREBASE_ADMIN_PROJECT_ID` | `api/list-*.js`가 서버에서 Firestore를 읽을 때 쓰는 Admin SDK 자격 증명. | Firebase 콘솔 → 프로젝트 설정 → 서비스 계정 → 새 비공개 키 생성(JSON)의 `project_id` |
| `FIREBASE_ADMIN_CLIENT_EMAIL` | 위와 동일 | 위 JSON의 `client_email` |
| `FIREBASE_ADMIN_PRIVATE_KEY` | 위와 동일. 여러 줄 PEM을 그대로 붙여넣는다(값 칸이 여러 줄을 지원함). 앞뒤 따옴표·쉼표가 딸려 들어가지 않도록 주의. | 위 JSON의 `private_key` |
| `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` (또는 `KV_REST_API_URL` / `KV_REST_API_TOKEN`) | **선택 사항(현재 미사용).** 공지/이벤트/FAQ/부원 목록의 L2 공유 캐싱(읽기 증폭 방어). 미설정 시 L1 메모리 캐시만으로 동작(기능은 정상, 인스턴스 간 공유가 없어 방어 효과가 줄어듦). Redis 응답이 2초 안에 없으면 그 요청은 Redis를 건너뛰고, 실패 후 60초간은 Redis를 아예 호출하지 않습니다(서킷 브레이커). | Vercel 대시보드 → Storage → Upstash 통합 추가 시 자동 생성(권장) |

세 값(`FIREBASE_ADMIN_*`) 중 하나라도 잘못되면 `/api/list-*`가 503을 반환하고, 클라이언트는 화면에 안내 배너를 띄운다(`src/js/loaderror.js`) — 콘솔이 아니라 화면에서 먼저 원인이 드러나도록 설계되어 있다. 정확한 에러 메시지는 Vercel 대시보드 → Deployments → 해당 배포 → Functions(Runtime Logs)에서 확인할 수 있다.

환경 변수는 **저장 시점이 아니라 다음 배포부터** 적용된다 — 값을 추가/수정한 뒤에는 Deployments 탭에서 Redeploy가 필요하다.

---

## ⚖️ 기여 및 행동 규범 (Contribution & Code of Conduct)

- **상호 존중:** 본 플랫폼은 동아리의 건전한 소통과 자치를 추구합니다. 실시간 소통망 및 댓글에서 욕설, 조롱, 도배성 메시지가 검출될 경우 관리자에 의해 경고 수치가 누적 가산되며, 누적 시 계정이 즉각 정지됩니다.
- **법적 처벌 고지:** 비인가 도구를 사용해 타인의 가입 정보를 무단 도용하거나 데이터베이스를 조작 및 폐쇄시키려는 악의적 목적의 침입 시도가 감지될 경우, 동아리는 관련 IP 및 접속 증거 로그를 취합하여 즉시 **KISA(한국인터넷진흥원) 및 경찰청 사이버범죄수사대**에 고발 수사 의뢰할 것을 엄중히 경고합니다.

---

## 📚 관련 문서 (Related Documents)

- [개인정보 처리방침](./개인정보%20처리방침.md)
- [커뮤니티 이용 가이드라인](./커뮤니티%20이용%20가이드라인.md)
- [관리자 계정 가이드](./관리자%20계정%20가이드.md)

---

## 📄 라이선스 (License)

This project is licensed under the Apache License 2.0 - See the LICENSE file for details.
