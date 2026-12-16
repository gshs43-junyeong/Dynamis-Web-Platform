// Firestore 보안 규칙 회귀 테스트.
//
// 규칙은 "고쳤다고 생각했는데 실제로는 안 고쳐진" 일이 유난히 잦다 — 조건 하나를
// 함수 안쪽에 넣었는지 top-level에 뒀는지에 따라 평가 결과가 달라지는 사례가 이
// 저장소에도 이미 여러 번 있었다(firebase.rules 주석 참고). 그래서 실제 공격
// 시나리오를 에뮬레이터에 그대로 던져 보고, 막혀야 할 것이 막히는지 + 정상 동작이
// 깨지지 않았는지를 함께 확인한다.
//
// 실행:
//   npm i --no-save firebase-tools @firebase/rules-unit-testing firebase
//   npm run test:rules
//
// 각 항목은 독립적이다(매 검사 전 clearFirestore 후 재시드).
//
// v1.0.1부터 규칙에 "관리자 전용 운영 모드"(adminOnlyMode)가 있다. 이 파일은 그
// 스위치를 끈 상태(= 부원 쓰기가 열려 있는 평상시)의 규칙을 검증한다 — 모드를
// 해제했을 때 기존 방어가 그대로 살아 있는지 확인하는 용도다. 모드가 켜진 실제
// 배포 상태는 test/rules.adminonly.test.mjs가 따로 검증한다.
import { readFileSync } from 'fs';
import {
    initializeTestEnvironment,
    assertSucceeds,
    assertFails,
} from '@firebase/rules-unit-testing';
import {
    doc, setDoc, updateDoc, deleteDoc, getDoc, getDocs, query, where,
    collection, writeBatch, increment,
    serverTimestamp, Bytes,
} from 'firebase/firestore';

// firebase.json의 firestore.rules 값과 같은 파일이어야 한다.
const RULES = 'firebase.rules';

const RULES_SRC = readFileSync(RULES, 'utf8');
const ADMIN_ONLY_FN = /function adminOnlyMode\(\) \{\s*return (true|false);\s*\}/;
if (!ADMIN_ONLY_FN.test(RULES_SRC)) throw new Error('firebase.rules에서 adminOnlyMode() 정의를 찾지 못했습니다.');
const OPEN_RULES = RULES_SRC.replace(ADMIN_ONLY_FN, 'function adminOnlyMode() {\n    return false;\n  }');

const testEnv = await initializeTestEnvironment({
    projectId: 'dynamis-audit',
    firestore: { rules: OPEN_RULES, host: '127.0.0.1', port: 8085 },
});

// 규칙의 KST 판정(request.time + 9h)과 동일하게 계산
function kstToday(offsetDays = 0) {
    const d = new Date(Date.now() + 9 * 3600 * 1000 + offsetDays * 86400000);
    return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() };
}
const TODAY = kstToday();
const now = () => Date.now();

const results = [];
async function check(id, desc, expect, fn, setup) {
    await reseed();
    if (setup) await seed(setup);
    // expect: 'block' = 반드시 거부되어야 함, 'allow' = 반드시 허용되어야 함
    let actual;
    try {
        await (expect === 'block' ? assertFails(fn()) : assertSucceeds(fn()));
        actual = expect;
    } catch {
        actual = expect === 'block' ? 'allow' : 'block';
    }
    const ok = actual === expect;
    results.push({ id, desc, expect, actual, ok });
    console.log(`${ok ? '  OK ' : 'FAIL'} [${id}] ${desc}  (기대=${expect} 실제=${actual})`);
}

async function seed(fn) { await testEnv.withSecurityRulesDisabled(async (c) => fn(c.firestore())); }

// ── 공통 시드 ────────────────────────────────────────────────────────────────
async function reseed() {
    await testEnv.clearFirestore();
    await seed(async (db) => {
        await setDoc(doc(db, 'users/alice'), { uid: 'alice', id: 'alice1', batch: '42기', name: '앨리스맨', role: 'member', warnings: 0 });
        // bob: warnings 필드가 아예 없는 계정 (실제 가입 코드가 만드는 형태) — L-5
        await setDoc(doc(db, 'users/bob'), { uid: 'bob', id: 'bob1', batch: '43기', name: '밥밥밥', role: 'member' });
        await setDoc(doc(db, 'users/carol'), { uid: 'carol', id: 'carol1', batch: '43기', name: '캐롤캐롤', role: 'general' });
        await setDoc(doc(db, 'users/admin1'), { uid: 'admin1', id: 'adm', batch: '41기', name: '관리자님', role: 'admin', warnings: 0 });

        await setDoc(doc(db, 'notices/n1'), {
            title: 'notice', content: 'body', authorId: 'alice', authorName: '앨리스맨',
            authorBatch: '42기', authorRole: 'member', date: '2026.8.6', timestamp: now(), pinned: false,
        });
        await setDoc(doc(db, 'notices/n1/comments/c1'), {
            content: '정상 댓글', authorId: 'alice', authorName: '앨리스맨',
            authorBatch: '42기', authorRole: 'member', date: '2026.8.6', timestamp: now(),
        });
        await setDoc(doc(db, 'faqs/f1'), {
            title: '질문', content: '내용', authorId: 'alice', authorName: '앨리스맨',
            authorBatch: '42기', authorRole: 'member', date: '2026.8.6', timestamp: now(),
        });
        await setDoc(doc(db, 'events/e1'), {
            title: 'evt', authorId: 'alice', authorName: '앨리스맨', authorBatch: '42기',
            authorRole: 'member', date: '2026.8.6', timestamp: now(), deadline: now() + 86400000,
        });
    });
}

const ctx = (uid) => testEnv.authenticatedContext(uid).firestore();

console.log('\n=== H-2 : update 경로 검증 부재 ===');
await reseed();
await check('H-2a', '댓글 update로 작성자명/등급 사칭 (alice→관리자 표기)', 'block', () =>
    updateDoc(doc(ctx('alice'), 'notices/n1/comments/c1'), {
        authorName: '관리자님', authorRole: 'admin', authorBatch: '41기',
    }));
await check('H-2b', '댓글 update로 본문 1000자 제한 우회 (60KB)', 'block', () =>
    updateDoc(doc(ctx('alice'), 'notices/n1/comments/c1'), { content: 'A'.repeat(60000) }));
await check('H-2c', '댓글 update로 첨부 files 배열 주입', 'block', () =>
    updateDoc(doc(ctx('alice'), 'notices/n1/comments/c1'), {
        files: [{ fileName: 'x', fileData: 'B'.repeat(300000) }],
    }));
await check('H-2d', '댓글 update로 authorId 타인 전가', 'block', () =>
    updateDoc(doc(ctx('alice'), 'notices/n1/comments/c1'), { authorId: 'bob' }));
await check('H-2e', '타인(부원)이 남의 FAQ 질문 본문을 임의 수정', 'block', () =>
    updateDoc(doc(ctx('bob'), 'faqs/f1'), { title: '변조됨', content: '변조' }));
await check('H-2f', '[정상] 본인 댓글 내용만 정상 수정', 'allow', () =>
    updateDoc(doc(ctx('alice'), 'notices/n1/comments/c1'), { content: '수정한 댓글' }));

console.log('\n=== H-3 : 일일 한도 우회 ===');
// 3으로 두는 이유: H-3d가 여기서 +1을 하는데, 시드가 일일 한도(5)면 6이 되어
// 정상적으로 거부된다(스키마 상한 = 실제 한도). 감소/삭제/날짜 되돌리기를 보는
// H-3a~c는 시작값 크기와 무관하므로 3으로 낮춰도 검증력이 그대로다.
const seedTrafficToday = async (db) => { await setDoc(doc(db, 'traffic/alice'), { ...TODAY, noticeCount: 3 }); };
await check('H-3a', 'traffic 문서 통째 삭제(오늘자 카운터 리셋)', 'block', () =>
    deleteDoc(doc(ctx('alice'), 'traffic/alice')), seedTrafficToday);
await check('H-3b', 'traffic update로 카운터를 0으로 되돌리기', 'block', () =>
    setDoc(doc(ctx('alice'), 'traffic/alice'), { ...TODAY, noticeCount: 0 }), seedTrafficToday);
await check('H-3c', 'traffic 날짜를 과거로 바꿔 리셋 유도', 'block', () =>
    setDoc(doc(ctx('alice'), 'traffic/alice'), { ...kstToday(-1), noticeCount: 0 }), seedTrafficToday);
await check('H-3d', '[정상] 카운터 증가(+1)는 허용', 'allow', () =>
    setDoc(doc(ctx('alice'), 'traffic/alice'), { ...TODAY, noticeCount: increment(1) }, { merge: true }), seedTrafficToday);

// 날짜가 바뀐 경우의 리셋은 반드시 허용되어야 한다
await check('H-3e', '[정상] 어제자 문서 → 오늘자로 리셋', 'allow',
    () => setDoc(doc(ctx('alice'), 'traffic/alice'), { ...TODAY, noticeCount: 1 }),
    async (db) => { await setDoc(doc(db, 'traffic/alice'), { ...kstToday(-1), noticeCount: 5 }); });
await check('H-3f', '[정상] 어제자 문서 삭제(탈퇴 정리)는 계속 허용', 'allow',
    () => deleteDoc(doc(ctx('alice'), 'traffic/alice')),
    async (db) => { await setDoc(doc(db, 'traffic/alice'), { ...kstToday(-1), noticeCount: 5 }); });

console.log('\n=== 정상 글쓰기 배치(쿼터 연동)가 계속 동작하는가 ===');
await reseed();
await check('Q-1', '[정상] 공지 작성 + 쿼터 +1 배치 (첫 글)', 'allow', async () => {
    const db = ctx('alice');
    const b = writeBatch(db);
    b.set(doc(db, 'notices/new1'), {
        title: 't', content: 'c', authorId: 'alice', authorName: '앨리스맨',
        authorBatch: '42기', authorRole: 'member', date: '2026.8.6', timestamp: now(), pinned: false,
    });
    b.set(doc(db, 'traffic/alice'), { ...TODAY, noticeCount: 1 });
    return b.commit();
});
await check('Q-2', '[정상] 같은 날 두 번째 공지 (increment 머지)', 'allow', async () => {
    const db = ctx('alice');
    const b = writeBatch(db);
    b.set(doc(db, 'notices/new2'), {
        title: 't2', content: 'c2', authorId: 'alice', authorName: '앨리스맨',
        authorBatch: '42기', authorRole: 'member', date: '2026.8.6', timestamp: now(), pinned: false,
    });
    b.set(doc(db, 'traffic/alice'), { ...TODAY, noticeCount: increment(1) }, { merge: true });
    return b.commit();
}, async (db) => { await setDoc(doc(db, 'traffic/alice'), { ...TODAY, noticeCount: 1 }); });
await check('Q-3', '쿼터 증가를 빼먹은 단독 공지 쓰기는 여전히 거부', 'block', () =>
    setDoc(doc(ctx('alice'), 'notices/solo'), {
        title: 't', content: 'c', authorId: 'alice', authorName: '앨리스맨',
        authorBatch: '42기', authorRole: 'member', date: '2026.8.6', timestamp: now(), pinned: false,
    }));
await check('Q-4', '[정상] 댓글 작성 + 쿼터 배치', 'allow', async () => {
    const db = ctx('bob');
    const b = writeBatch(db);
    b.set(doc(db, 'notices/n1/comments/cbob'), {
        content: '밥의 댓글', authorId: 'bob', authorName: '밥밥밥',
        authorBatch: '43기', authorRole: 'member', date: '2026.8.6', timestamp: now(),
    });
    b.set(doc(db, 'traffic/bob'), { ...TODAY, commentCount: 1 });
    return b.commit();
});

console.log('\n=== M-4 : events update 첨부 검증 누락 ===');
await reseed();
await check('M-4a', '이벤트 update로 700KB 초과 첨부 주입', 'block', () =>
    updateDoc(doc(ctx('alice'), 'events/e1'), {
        files: [{ fileName: 'big', fileData: 'C'.repeat(900000) }],
    }));

console.log('\n=== L-5 : warnings 필드 없는 계정의 소개글 저장 (기능 장애) ===');
await reseed();
await check('L-5a', '[정상] warnings 필드가 없는 계정이 본인 소개글 저장', 'allow', () =>
    updateDoc(doc(ctx('bob'), 'users/bob'), { description: '안녕하세요 밥입니다' }));
await check('L-5b', '[정상] warnings 필드가 있는 계정이 본인 소개글 저장', 'allow', () =>
    updateDoc(doc(ctx('alice'), 'users/alice'), { description: '앨리스 소개' }));
// M-5로 경고가 sanctions/{uid}로 옮겨간 뒤로는 users.warnings는 그냥 아무 의미
// 없는 필드다 — isValidUserUpdate가 더 이상 이 필드를 보지 않으므로 값을 뭘로
// 보내든 통과한다(진짜 보호 대상인 sanctions는 W-3/W-6/W-7이 검증한다).
await check('L-5c', '[정상] users.warnings는 이제 아무 의미 없는 필드(sanctions가 진짜 보호 대상)', 'allow',
    () => updateDoc(doc(ctx('alice'), 'users/alice'), { warnings: 0, description: 'x' }),
    async (db) => setDoc(doc(db, 'users/alice'), { uid: 'alice', id: 'alice1', batch: '42기', name: '앨리스맨', role: 'member', warnings: 3 }));
await check('L-5d', '[정상] 관리자는 경고를 부여할 수 있다', 'allow', () =>
    updateDoc(doc(ctx('admin1'), 'users/bob'), { warnings: 1, hasUnseenWarning: true }));

console.log('\n=== L-3 / DoS-1 : serverTimeCheck 컬렉션 폐지 ===');
await reseed();
// 시계 오차 측정을 HTTP Date 헤더로 옮기면서 이 컬렉션을 없앴다. 규칙에 경로가
// 없으면 기본 거부이므로, 정상 형태의 쓰기까지 전부 막히는 것이 기대 동작이다.
await check('L-3a', 'serverTimeCheck에 임의 대용량 페이로드 쓰기', 'block', () =>
    setDoc(doc(ctx('alice'), 'serverTimeCheck/alice'), { junk: 'D'.repeat(500000) }));
await check('DoS-1', '폐지된 serverTimeCheck에 정상 형태 쓰기(무제한 쓰기 경로)', 'block', () =>
    setDoc(doc(ctx('alice'), 'serverTimeCheck/alice'), { t: serverTimestamp() }));

console.log('\n=== L-2 : 하위 문서 timestamp 신선도 ===');
await reseed();
await check('L-2a', '댓글에 미래 timestamp를 실어 정렬 상단 고정', 'block', async () => {
    const db = ctx('alice');
    const b = writeBatch(db);
    b.set(doc(db, 'notices/n1/comments/future'), {
        content: '미래 댓글', authorId: 'alice', authorName: '앨리스맨', authorBatch: '42기',
        authorRole: 'member', date: '2026.8.6', timestamp: 9999999999999,
    });
    b.set(doc(db, 'traffic/alice'), { ...TODAY, commentCount: 1 });
    return b.commit();
});

console.log('\n=== 추가 발견: update로 timestamp 위조(정렬 상단 점유) ===');
await check('X-1', '본인 공지 update로 timestamp를 미래값으로 변조', 'block', () =>
    updateDoc(doc(ctx('alice'), 'notices/n1'), { timestamp: 9999999999999 }));
await check('X-2', '본인 이벤트 update로 timestamp를 미래값으로 변조', 'block', () =>
    updateDoc(doc(ctx('alice'), 'events/e1'), { timestamp: 9999999999999 }));
await check('X-3', '[정상] 본인 공지 본문 수정은 계속 가능', 'allow', () =>
    updateDoc(doc(ctx('alice'), 'notices/n1'), { content: '고친 본문' }));
await check('X-4', '댓글에 정의되지 않은 필드 주입(hasOnly)', 'block', async () => {
    const db = ctx('alice');
    const b = writeBatch(db);
    b.set(doc(db, 'notices/n1/comments/extra'), {
        content: 'x', authorId: 'alice', authorName: '앨리스맨', authorBatch: '42기',
        authorRole: 'member', date: '2026.8.6', timestamp: now(), isAdminBadge: true,
    });
    b.set(doc(db, 'traffic/alice'), { ...TODAY, commentCount: 1 });
    return b.commit();
});

console.log('\n=== DoS-2 : traffic 단독 반복 쓰기로 일일 쓰기 할당량 소진 ===');
await reseed();
// 예전에는 countersNotDecreasing()이 >= 비교라 "완전히 같은 값"을 무한히 다시
// 쓰는 것이 통과했다(실측 60/60 성공). 계정 하나로 하루 20,000건을 태울 수 있었다.
await check('DoS-2a', '오늘자 traffic에 같은 값을 다시 쓰기(무증가)', 'block',
    () => setDoc(doc(ctx('alice'), 'traffic/alice'), { ...TODAY, noticeCount: 1 }),
    async (db) => setDoc(doc(db, 'traffic/alice'), { ...TODAY, noticeCount: 1 }));

// downloadBytes는 본문 쓰기에 묶이지 않는 유일한 단독 쓰기 경로였다.
// 1바이트씩 올리며 반복하면 횟수 제한이 되지 않으므로 같은 날 변경 자체를 막는다.
await check('DoS-2b', 'downloadBytes만 올리는 단독 쓰기', 'block',
    () => setDoc(doc(ctx('alice'), 'traffic/alice'), { ...TODAY, noticeCount: 1, downloadBytes: 1 }),
    async (db) => setDoc(doc(db, 'traffic/alice'), { ...TODAY, noticeCount: 1, downloadBytes: 0 }));

// 카운터 상한을 실제 일일 한도와 맞춰, 올릴 수 있는 횟수 자체를 묶는다.
await check('DoS-2c', '건수 카운터를 실제 한도(공지 5) 위로 올리기', 'block',
    () => setDoc(doc(ctx('alice'), 'traffic/alice'), { ...TODAY, noticeCount: 6 }),
    async (db) => setDoc(doc(db, 'traffic/alice'), { ...TODAY, noticeCount: 5 }));

await check('DoS-2d', '[정상] 실제 글쓰기에 동반된 카운터 +1은 계속 허용', 'allow', async () => {
    const db = ctx('alice');
    const b = writeBatch(db);
    b.set(doc(db, 'notices/n-dos'), {
        title: 'DoS 회귀', content: '본문', tag: '기타', authorId: 'alice',
        authorName: '앨리스맨', authorBatch: '42기', authorRole: 'member',
        date: '2026.8.6', timestamp: now(), likes: 0, pinned: false, hasFiles: false,
    });
    b.set(doc(db, 'traffic/alice'), { ...TODAY, noticeCount: 2 });
    return b.commit();
}, async (db) => setDoc(doc(db, 'traffic/alice'), { ...TODAY, noticeCount: 1 }));

await check('DoS-2e', '[정상] 날짜가 바뀌면 카운터 통째 리셋은 계속 허용', 'allow',
    () => setDoc(doc(ctx('alice'), 'traffic/alice'), { ...TODAY, noticeCount: 1 }),
    async (db) => setDoc(doc(db, 'traffic/alice'), { y: 2020, m: 1, d: 1, noticeCount: 5 }));

console.log('\n=== 기존 방어가 유지되는지 (회귀) ===');
await reseed();
await check('R-1', '작성자 사칭 create는 여전히 차단', 'block', async () => {
    const db = ctx('bob');
    const b = writeBatch(db);
    b.set(doc(db, 'notices/imp'), {
        title: 't', content: 'c', authorId: 'bob', authorName: '앨리스맨',
        authorBatch: '42기', authorRole: 'admin', date: '2026.8.6', timestamp: now(), pinned: false,
    });
    b.set(doc(db, 'traffic/bob'), { ...TODAY, noticeCount: 1 });
    return b.commit();
});
await check('R-2', '셀프 고정(pinned) create는 여전히 차단', 'block', async () => {
    const db = ctx('bob');
    const b = writeBatch(db);
    b.set(doc(db, 'notices/pin'), {
        title: 't', content: 'c', authorId: 'bob', authorName: '밥밥밥',
        authorBatch: '43기', authorRole: 'member', date: '2026.8.6', timestamp: now(), pinned: true,
    });
    b.set(doc(db, 'traffic/bob'), { ...TODAY, noticeCount: 1 });
    return b.commit();
});
await check('R-3', '미승인(general) 계정의 공지 작성은 여전히 차단', 'block', async () => {
    const db = ctx('carol');
    const b = writeBatch(db);
    b.set(doc(db, 'notices/gen'), {
        title: 't', content: 'c', authorId: 'carol', authorName: '캐롤캐롤',
        authorBatch: '43기', authorRole: 'general', date: '2026.8.6', timestamp: now(), pinned: false,
    });
    b.set(doc(db, 'traffic/carol'), { ...TODAY, noticeCount: 1 });
    return b.commit();
});
await check('R-4', '좋아요 취소(delete)는 여전히 차단', 'block',
    () => deleteDoc(doc(ctx('alice'), 'notices/n1/likes/alice')),
    async (db) => setDoc(doc(db, 'notices/n1/likes/alice'), { uid: 'alice', timestamp: now() }));
await check('R-5', '비로그인 users 열람은 여전히 차단', 'block', () =>
    getDoc(doc(testEnv.unauthenticatedContext().firestore(), 'users/alice')));
await check('R-6', '[정상] 비로그인 memberProfiles 열람은 계속 허용', 'allow', () =>
    getDoc(doc(testEnv.unauthenticatedContext().firestore(), 'memberProfiles/alice')));
await check('R-7', '[정상] 관리자는 타인 등급 변경 가능', 'allow', () =>
    updateDoc(doc(ctx('admin1'), 'users/bob'), { role: 'honored' }));

console.log('\n=== 가입 플로우(auth.js 변경분: warnings: 0 명시) ===');
await check('S-1', '[정상] 신규 가입 users 문서 생성 (warnings: 0 포함)', 'allow', () =>
    setDoc(doc(ctx('newbie'), 'users/newbie'), {
        uid: 'newbie', id: 'newbie1', batch: '44기', name: '신입회원',
        role: 'general', warnings: 0, createdAt: now(),
    }));
await check('S-2', '가입 시 role을 admin으로 실어 보내는 자가 승격은 여전히 차단', 'block', () =>
    setDoc(doc(ctx('newbie'), 'users/newbie'), {
        uid: 'newbie', id: 'newbie1', batch: '44기', name: '신입회원',
        role: 'admin', warnings: 0, createdAt: now(),
    }));
// M-5로 warnings가 sanctions/{uid}로 옮겨간 뒤로는 isValidUser가 이 필드를 아예
// 안 본다 — 가입 시 뭘 보내든 의미 없는 여분 필드일 뿐이라 통과가 정상이다.
await check('S-3', '[정상] 가입 시 users.warnings에 값을 실어 보내도 무의미(sanctions만 진짜 보호 대상)', 'allow', () =>
    setDoc(doc(ctx('newbie'), 'users/newbie'), {
        uid: 'newbie', id: 'newbie1', batch: '44기', name: '신입회원',
        role: 'general', warnings: -5, createdAt: now(),
    }));
await check('S-4', '[정상] 신규 가입자가 곧바로 소개글 저장 (L-5 회귀)', 'allow',
    () => updateDoc(doc(ctx('newbie'), 'users/newbie'), { description: '반갑습니다' }),
    async (db) => setDoc(doc(db, 'users/newbie'), {
        uid: 'newbie', id: 'newbie1', batch: '44기', name: '신입회원',
        role: 'general', warnings: 0, createdAt: now(),
    }));

console.log('\n=== M-1 : 미승인(general) 계정의 공개 프로필 노출 ===');
await check('M-1a', '가입 직후(general) 계정이 공개 프로필을 만드는 것 차단', 'block', () =>
    setDoc(doc(ctx('carol'), 'memberProfiles/carol'), {
        uid: 'carol', name: '캐롤캐롤', batch: '43기', role: 'general', description: '',
    }));
await check('M-1b', '[정상] 승인된 부원은 공개 프로필 생성 가능', 'allow', () =>
    setDoc(doc(ctx('alice'), 'memberProfiles/alice'), {
        uid: 'alice', name: '앨리스맨', batch: '42기', role: 'member', description: '',
    }));
await check('M-1c', '[정상] 강등 시 관리자가 공개 프로필 삭제 가능', 'allow',
    () => deleteDoc(doc(ctx('admin1'), 'memberProfiles/alice')),
    async (db) => setDoc(doc(db, 'memberProfiles/alice'), {
        uid: 'alice', name: '앨리스맨', batch: '42기', role: 'member', description: '',
    }));
await check('M-1d', '공개 프로필 등급을 실제보다 높게 위조 차단', 'block', () =>
    setDoc(doc(ctx('alice'), 'memberProfiles/alice'), {
        uid: 'alice', name: '앨리스맨', batch: '42기', role: 'admin', description: '',
    }));

console.log('\n=== M-2 : users 읽기 범위 축소 ===');
await check('M-2a', '로그인만 한 사용자가 남의 계정 문서 열람', 'block', () =>
    getDoc(doc(ctx('carol'), 'users/alice')));
await check('M-2b', '[정상] 본인 계정 문서는 열람 가능', 'allow', () =>
    getDoc(doc(ctx('alice'), 'users/alice')));
await check('M-2c', '[정상] 관리자는 남의 계정 문서 열람 가능', 'allow', () =>
    getDoc(doc(ctx('admin1'), 'users/alice')));

console.log('\n=== M-6 : usernames 아이디 선점 ===');
await check('M-6a', '남의 아이디를 임의로 선점', 'block', () =>
    setDoc(doc(ctx('alice'), 'usernames/hong_gildong'), {
        uid: 'alice', batch: '42기', name: '홍길동인',
    }));
await check('M-6b', '본인 uid가 아닌 값으로 usernames 생성', 'block', () =>
    setDoc(doc(ctx('alice'), 'usernames/alice1'), {
        uid: 'bob', batch: '42기', name: '앨리스맨',
    }));
await check('M-6c', '[정상] 본인 users.id와 일치하는 문서는 생성 가능', 'allow', () =>
    setDoc(doc(ctx('alice'), 'usernames/alice1'), {
        uid: 'alice', batch: '42기', name: '앨리스맨',
    }));
await check('M-6d', '[정상] 가입 중복 검사용 질의(list)는 계속 허용', 'allow', () =>
    getDocs(query(collection(ctx('alice'), 'usernames'), where('batch', '==', '42기'), where('name', '==', '앨리스맨'))));

console.log('\n=== L-13 : 이벤트 본문 문서 / 마감 시각 ===');
await check('L-13a', "content 하위 문서를 'main' 외 임의 ID로 무제한 생성", 'block', () =>
    setDoc(doc(ctx('alice'), 'events/e1/content/spam1'), { content: 'x' }));
await check('L-13b', '[정상] main 본문 작성은 계속 가능', 'allow', () =>
    setDoc(doc(ctx('alice'), 'events/e1/content/main'), { content: '행사 본문' }));
await check('L-13c', '작성자가 마감 시각을 사후 연장', 'block', () =>
    updateDoc(doc(ctx('alice'), 'events/e1'), { deadline: now() + 999999999 }));

console.log('\n=== L-6 : 이름 문자 검증 서버 이식 ===');
await check('L-6a', '제로폭 문자를 섞은 이름으로 가입', 'block', () =>
    setDoc(doc(ctx('newbie'), 'users/newbie'), {
        uid: 'newbie', id: 'newbie1', batch: '44기', name: '신입\u200b회원',
        role: 'general', warnings: 0, createdAt: now(),
    }));
await check('L-6b', '[정상] 한글 정상 이름은 통과', 'allow', () =>
    setDoc(doc(ctx('newbie'), 'users/newbie'), {
        uid: 'newbie', id: 'newbie1', batch: '44기', name: '신입회원',
        role: 'general', warnings: 0, createdAt: now(),
    }));

console.log('\n=== L-1 : 첨부 파일명 / MIME ===');
const noticeWith = (files) => async () => {
    const db = ctx('alice');
    const b = writeBatch(db);
    b.set(doc(db, 'notices/att'), {
        title: 't', content: 'c', authorId: 'alice', authorName: '앨리스맨',
        authorBatch: '42기', authorRole: 'member', date: '2026.8.6',
        timestamp: now(), pinned: false, files,
    });
    b.set(doc(db, 'traffic/alice'), { ...TODAY, noticeCount: 1 });
    return b.commit();
};
await check('L-1a', 'data:text/html 첨부(로컬 실행 위험)', 'block',
    noticeWith([{ fileName: 'report.html', fileSize: 10, fileData: 'data:text/html;base64,PHNjcmlwdD4=' }]));
await check('L-1b', 'image/svg+xml 첨부', 'block',
    noticeWith([{ fileName: 'a.svg', fileSize: 10, fileData: 'data:image/svg+xml;base64,PHN2Zz4=' }]));
await check('L-1c', 'RTL override(U+202E)를 넣은 파일명', 'block',
    noticeWith([{ fileName: '\u202Ecod.exe', fileSize: 10, fileData: 'data:application/pdf;base64,AAA=' }]));
await check('L-1d', '경로 구분자가 든 파일명', 'block',
    noticeWith([{ fileName: '../../etc/passwd', fileSize: 10, fileData: 'data:application/pdf;base64,AAA=' }]));
await check('L-1e', '[정상] 한글 이름의 PDF 첨부는 계속 허용', 'allow',
    noticeWith([{ fileName: '재료역학 정리.pdf', fileSize: 10, fileData: 'data:application/pdf;base64,AAA=' }]));
await check('L-1f', '[정상] 한글 이름의 hwp/zip 첨부도 계속 허용(허용목록 방식 아님)', 'allow',
    noticeWith([{ fileName: '세미나 자료.hwp', fileSize: 10, fileData: 'data:application/x-hwp;base64,AAA=' }]));

console.log('\n=== L-14 : 서버 한도를 클라이언트 바이트 한도에 맞춤 ===');
await check('L-14a', '클라이언트 한도(2000B)를 넘는 공지 본문', 'block', async () => {
    const db = ctx('alice');
    const b = writeBatch(db);
    b.set(doc(db, 'notices/big'), {
        title: 't', content: 'A'.repeat(9000), authorId: 'alice', authorName: '앨리스맨',
        authorBatch: '42기', authorRole: 'member', date: '2026.8.6', timestamp: now(), pinned: false,
    });
    b.set(doc(db, 'traffic/alice'), { ...TODAY, noticeCount: 1 });
    return b.commit();
});

console.log('\n=== M-3 : 공지 카드/본문 분리 (notices/{id}/content/main) ===');
await check('N-1', "[정상] 새 형태 카드(content/files 없음) 생성", 'allow', async () => {
    const db = ctx('alice');
    const b = writeBatch(db);
    b.set(doc(db, 'notices/split1'), {
        title: 't', tag: '기타', authorId: 'alice', authorName: '앨리스맨',
        authorBatch: '42기', authorRole: 'member', date: '2026.8.6',
        timestamp: now(), pinned: false, hasFiles: false,
    });
    b.set(doc(db, 'traffic/alice'), { ...TODAY, noticeCount: 1 });
    return b.commit();
}, async (db) => {});
await check('N-2', '[정상] 본인 소유 카드 뒤이어 content/main 작성', 'allow',
    () => setDoc(doc(ctx('alice'), 'notices/n1/content/main'), { content: '본문', files: [] }));
await check('N-3', '타인 소유 카드에 content/main 작성 시도', 'block', () =>
    setDoc(doc(ctx('bob'), 'notices/n1/content/main'), { content: '해킹', files: [] }));
await check('N-4', '[정상] 관리자는 남의 카드에도 content/main 작성 가능', 'allow', () =>
    setDoc(doc(ctx('admin1'), 'notices/n1/content/main'), { content: '관리자 수정', files: [] }));
await check('N-5', "content/main 문서 ID를 'main' 외 임의로 생성 차단", 'block', () =>
    setDoc(doc(ctx('alice'), 'notices/n1/content/spam'), { content: 'x', files: [] }));
await check('N-6', 'content/main 본문이 클라이언트 한도(2000B) 초과', 'block', () =>
    setDoc(doc(ctx('alice'), 'notices/n1/content/main'), { content: 'A'.repeat(3000), files: [] }));
await check('N-7', 'content/main에 700KB 초과 첨부', 'block', () =>
    setDoc(doc(ctx('alice'), 'notices/n1/content/main'), {
        content: '본문', files: [{ fileName: 'big.pdf', fileSize: 1, fileData: 'data:application/pdf;base64,' + 'A'.repeat(750000) }],
    }));
await check('N-8', '[정상] 비로그인도 content/main 읽기는 가능', 'allow',
    () => getDoc(doc(testEnv.unauthenticatedContext().firestore(), 'notices/n1/content/main')),
    async (db) => setDoc(doc(db, 'notices/n1/content/main'), { content: '본문', files: [] }));
await check('N-9', '[정상] 작성자 본인이 content/main 삭제', 'allow',
    () => deleteDoc(doc(ctx('alice'), 'notices/n1/content/main')),
    async (db) => setDoc(doc(db, 'notices/n1/content/main'), { content: '본문', files: [] }));
await check('N-10', '타인이 content/main 삭제 시도', 'block',
    () => deleteDoc(doc(ctx('bob'), 'notices/n1/content/main')),
    async (db) => setDoc(doc(db, 'notices/n1/content/main'), { content: '본문', files: [] }));

console.log('\n=== M-3 : 옛 형태(카드에 content 그대로 있는) 공지 하위 호환 ===');
await check('N-11', '[정상] 옛 형태 카드(고정 토글처럼 content 그대로 둔 채 부분 수정)', 'allow',
    () => updateDoc(doc(ctx('admin1'), 'notices/legacy1'), { pinned: true }),
    async (db) => setDoc(doc(db, 'notices/legacy1'), {
        title: '옛 공지', content: '옛 본문', files: [], authorId: 'alice', authorName: '앨리스맨',
        authorBatch: '42기', authorRole: 'member', date: '2026.8.1', timestamp: now(), pinned: false,
    }));
await check('N-12', '[정상] 옛 형태 카드는 본인이 삭제 가능', 'allow',
    () => deleteDoc(doc(ctx('alice'), 'notices/legacy1')),
    async (db) => setDoc(doc(db, 'notices/legacy1'), {
        title: '옛 공지', content: '옛 본문', files: [], authorId: 'alice', authorName: '앨리스맨',
        authorBatch: '42기', authorRole: 'member', date: '2026.8.1', timestamp: now(), pinned: false,
    }));

console.log('\n=== M-5 : 제재 이력 분리 (sanctions/{uid}) ===');
await check('W-1', '[정상] 관리자가 처음 경고 부여 (문서 생성)', 'allow', () =>
    setDoc(doc(ctx('admin1'), 'sanctions/alice'), { count: 1, hasUnseenWarning: true }, { merge: true }));
await check('W-2', '[정상] 관리자가 두 번째 경고 부여 (카운터 증가)', 'allow',
    () => setDoc(doc(ctx('admin1'), 'sanctions/alice'), { count: increment(1), hasUnseenWarning: true }, { merge: true }),
    async (db) => setDoc(doc(db, 'sanctions/alice'), { count: 1, hasUnseenWarning: true }));
await check('W-3', '본인이 스스로에게 경고를 부여/조정 시도', 'block', () =>
    setDoc(doc(ctx('alice'), 'sanctions/alice'), { count: 1, hasUnseenWarning: true }, { merge: true }));
await check('W-4', '부원이 남에게 경고 부여 시도', 'block', () =>
    setDoc(doc(ctx('bob'), 'sanctions/alice'), { count: 1, hasUnseenWarning: true }, { merge: true }));
await check('W-5', '[정상] 본인이 "확인함" 표시만 하는 것은 허용', 'allow',
    () => updateDoc(doc(ctx('alice'), 'sanctions/alice'), { hasUnseenWarning: false }),
    async (db) => setDoc(doc(db, 'sanctions/alice'), { count: 2, hasUnseenWarning: true }));
await check('W-6', '본인이 "확인함" 표시하면서 count를 몰래 낮추는 것 차단', 'block',
    () => updateDoc(doc(ctx('alice'), 'sanctions/alice'), { count: 0, hasUnseenWarning: false }),
    async (db) => setDoc(doc(db, 'sanctions/alice'), { count: 2, hasUnseenWarning: true }));
await check('W-7', '본인이 count를 늘리는 것도 차단(자기 자신 가중 방지)', 'block',
    () => updateDoc(doc(ctx('alice'), 'sanctions/alice'), { count: 99 }),
    async (db) => setDoc(doc(db, 'sanctions/alice'), { count: 2, hasUnseenWarning: true }));
await check('W-8', '삭제는 관리자도 불가 (탈퇴·재가입으로 지워지면 안 됨)', 'block',
    () => deleteDoc(doc(ctx('admin1'), 'sanctions/alice')),
    async (db) => setDoc(doc(db, 'sanctions/alice'), { count: 2, hasUnseenWarning: true }));
await check('W-9', '타인의 경고 이력 열람 차단', 'block',
    () => getDoc(doc(ctx('bob'), 'sanctions/alice')),
    async (db) => setDoc(doc(db, 'sanctions/alice'), { count: 2, hasUnseenWarning: true }));
await check('W-10', '[정상] 본인 경고 이력은 열람 가능', 'allow',
    () => getDoc(doc(ctx('alice'), 'sanctions/alice')),
    async (db) => setDoc(doc(db, 'sanctions/alice'), { count: 2, hasUnseenWarning: true }));
await check('W-11', '정의되지 않은 필드 주입 차단(hasOnly)', 'block', () =>
    setDoc(doc(ctx('admin1'), 'sanctions/alice'), { count: 1, hasUnseenWarning: true, note: '메모' }, { merge: true }));
await check('W-12', '[정상] 경고 이력이 users 문서 재생성과 무관하게 살아남는지 (탈퇴 후 재가입 시나리오)', 'allow', async () => {
    // 1) 관리자가 경고 부여
    await setDoc(doc(ctx('admin1'), 'sanctions/alice'), { count: 3, hasUnseenWarning: true }, { merge: true });
    // 2) alice가 계정을 삭제(탈퇴) — users 문서만 지워짐
    await deleteDoc(doc(ctx('alice'), 'users/alice'));
    // 3) 같은 uid로 재가입 — sanctions/alice는 규칙상 손댈 수 없으니 그대로다.
    const db = ctx('alice');
    await setDoc(doc(db, 'users/alice'), {
        uid: 'alice', id: 'alice1', batch: '42기', name: '앨리스맨', role: 'general',
    });
    const snap = await getDoc(doc(db, 'sanctions/alice'));
    if (!snap.exists() || snap.data().count !== 3) throw new Error('경고 이력이 사라짐: ' + JSON.stringify(snap.data()));
    return true;
});

console.log('\n=== users 문서에서 warnings 필드가 빠진 뒤에도 정상 동작 ===');
await check('W-13', '[정상] warnings 필드 없이 소개글 저장', 'allow', () =>
    updateDoc(doc(ctx('bob'), 'users/bob'), { description: '경고 없는 계정' }));

console.log('\n=== v1.0.1 분할 첨부는 관리자 전용 (모드 해제 상태에서도) ===');
await reseed();
await check('CH-1', '부원이 분할 조각 문서를 직접 작성', 'block', () =>
    setDoc(doc(ctx('alice'), 'notices/n1/chunks/abc_0'), { data: Bytes.fromUint8Array(new Uint8Array(1000)) }));
await check('CH-2', '부원이 본문에 분할 첨부 항목(10MB)을 싣기', 'block', () =>
    setDoc(doc(ctx('alice'), 'notices/n1/content/main'), {
        content: '본문',
        files: [{ fileName: 'big.pdf', fileSize: 10000000, mime: 'application/pdf', chunkCount: 11, fileId: 'abc' }],
    }));
await check('CH-3', '[정상] 부원의 인라인 첨부는 그대로 허용', 'allow', () =>
    setDoc(doc(ctx('alice'), 'notices/n1/content/main'), {
        content: '본문', files: [{ fileName: 'a.pdf', fileSize: 3, fileData: 'data:application/pdf;base64,AAA=' }],
    }));

await testEnv.cleanup();

const failed = results.filter((r) => !r.ok);
console.log('\n' + '='.repeat(64));
console.log(`총 ${results.length}건 / 통과 ${results.length - failed.length} / 미통과 ${failed.length}`);
if (failed.length) {
    console.log('\n미통과(= 취약점이 살아있거나 정상 동작이 깨짐):');
    for (const f of failed) console.log(`  [${f.id}] ${f.desc} → 기대 ${f.expect} 였으나 ${f.actual}`);
}
process.exit(failed.length ? 1 : 0);
