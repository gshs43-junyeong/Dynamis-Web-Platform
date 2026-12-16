// 운영 모드 스위치 (v1.0.1~).
//
// 학교의 교내 로그인 서비스 중단 안내에 따라, 서버를 옮기며 보안을 다시 정비할
// 때까지(예정: 내년 1월 Cloudflare 이전) 관리자 외 로그인·회원가입과 모든 쓰기를
// 막는다. 게시글(공지·이벤트·FAQ·부원 소개) 열람과 첨부 다운로드는 누구나 가능하다.
//
// 이 값은 화면(UI)만 바꾼다. 실제 차단은 firebase.rules의 adminOnlyMode()가 한다 —
// 해제할 때는 두 곳을 함께 false로 바꾸고 규칙을 다시 배포할 것.
export const ADMIN_ONLY_MODE = true;

export const ADMIN_ONLY_LOGIN_NOTICE =
    '학교 측 교내 로그인 서비스 중단 안내에 따라 현재 관리자 외 로그인과 회원가입이 중단되었습니다. 게시글 열람과 첨부파일 다운로드는 로그인 없이 누구나 가능합니다.';

export const ADMIN_ONLY_REJECT_MESSAGE =
    '현재 관리자 외 로그인이 중단되었습니다.\n학교 측 교내 로그인 서비스 중단 안내에 따른 조치이며, 게시글은 로그인 없이 열람할 수 있습니다.';

export const SIGNUP_CLOSED_MESSAGE =
    '현재 회원가입이 중단되었습니다.\n학교 측 교내 로그인 서비스 중단 안내에 따른 조치이며, 게시글은 로그인 없이 열람할 수 있습니다.';

export const FAQ_WRITE_DISABLED_MESSAGE =
    '🔒 로그인 및 회원가입 제한으로 인해 현재 FAQ 질문 작성 기능을 사용할 수 없습니다. 기존 질문과 답변은 누구나 열람할 수 있습니다.';
