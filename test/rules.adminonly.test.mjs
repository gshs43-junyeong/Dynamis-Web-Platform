// v1.0.1 "관리자 전용 운영 모드" + 관리자 분할 첨부(chunks) 규칙 검증.
//
// 학교 측 교내 로그인 서비스 중단 안내에 따라 관리자 외 로그인·쓰기를 막은 상태를
// 검증한다. firebase.rules의 adminOnlyMode()를 강제로 켠 사본으로 돌린다 — 모드를
// 해제한 평상시 규칙은 test/rules.test.mjs가 검증한다.
//
// 실행:
//   npm i --no-save firebase-tools @firebase/rules-unit-testing
//   npm run test:rules
import { readFileSync } from 'fs';
import {
    initializeTestEnvironment,
    assertSucceeds,
    assertFails,
} from '@firebase/rules-unit-testing';
import {
    doc, setDoc, updateDoc, deleteDoc, getDoc, getDocs,
    collection, writeBatch, Bytes,
} from 'firebase/firestore';

const RULES_SRC = readFileSync('firebase.rules', 'utf8');
const ADMIN_ONLY_FN = /function adminOnlyMode\(\) \{\s*return (true|false);\s*\}/;
if (!ADMIN_ONLY_FN.test(RULES_SRC)) throw new Error('firebase.rules에서 adminOnlyMode() 정의를 찾지 못했습니다.');
const ADMIN_ONLY_RULES = RULES_SRC.replace(ADMIN_ONLY_FN, 'function adminOnlyMode() {\n    return true;\n  }');

const testEnv = await initializeTestEnvironment({
    projectId: 'dynamis-adminonly',
    firestore: { rules: ADMIN_ONLY_RULES, host: '127.0.0.1', port: 8085 },
});

function kstToday(offsetDays = 0) {
    const d = new Date(Date.now() + 9 * 3600 * 1000 + offsetDays * 86400000);
    return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() };
}
const TODAY = kstToday();
const now = () => Date.now();
const bytes = (n) => Bytes.fromUint8Array(new Uint8Array(n).fill(7));

const results = [];
async function check(id, desc, expect, fn, setup) {
    await reseed();
    if (setup) await seed(setup);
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

const ALICE = { authorId: 'alice', authorName: '앨리스맨', authorBatch: '42기', authorRole: 'member' };
const ADMIN = { authorId: 'admin1', authorName: '관리자님', authorBatch: '41기', authorRole: 'admin' };

async function reseed() {
    await testEnv.clearFirestore();
    await seed(async (db) => {
        await setDoc(doc(db, 'users/alice'), { uid: 'alice', id: 'alice1', batch: '42기', name: '앨리스맨', role: 'member' });
        await setDoc(doc(db, 'users/admin1'), { uid: 'admin1', id: 'adm', batch: '41기', name: '관리자님', role: 'admin' });
        await setDoc(doc(db, 'memberProfiles/alice'), { uid: 'alice', name: '앨리스맨', batch: '42기', role: 'member', description: '' });
        await setDoc(doc(db, 'notices/n1'), { title: 'notice', ...ALICE, date: '2026.8.6', timestamp: now(), pinned: false });
        await setDoc(doc(db, 'notices/n1/content/main'), { content: '본문', files: [] });
        await setDoc(doc(db, 'notices/n1/comments/c1'), { content: '댓글', ...ALICE, date: '2026.8.6', timestamp: now() });
        await setDoc(doc(db, 'notices/n2'), { title: 'admin notice', ...ADMIN, date: '2026.8.6', timestamp: now(), pinned: false });
        await setDoc(doc(db, 'notices/n2/chunks/fileA_0'), { data: bytes(10) });
        await setDoc(doc(db, 'faqs/f1'), { title: '질문', content: '내용', ...ALICE, date: '2026.8.6', timestamp: now() });
        await setDoc(doc(db, 'events/live'), { title: 'live', ...ADMIN, date: '2026.8.6', timestamp: now(), deadline: now() + 86400000 });
        await setDoc(doc(db, 'events/live/chunks/fileB_0'), { data: bytes(10) });
        await setDoc(doc(db, 'events/done'), { title: 'done', ...ADMIN, date: '2026.8.6', timestamp: now() - 7200000, deadline: now() - 3600000 });
        await setDoc(doc(db, 'events/done/chunks/fileC_0'), { data: bytes(10) });
        await setDoc(doc(db, 'sanctions/alice'), { count: 1, hasUnseenWarning: true });
    });
}

const ctx = (uid) => testEnv.authenticatedContext(uid).firestore();
const anon = () => testEnv.unauthenticatedContext().firestore();
const chunked = (over = {}) => ({ fileName: '발표자료.pptx', fileSize: 9 * 1024 * 1024, mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', chunkCount: 11, fileId: 'AbC123', ...over });

console.log('\n=== AO : 관리자 외 쓰기 차단 ===');
await check('AO-1', '부원 공지 작성(쿼터 배치 포함)', 'block', async () => {
    const db = ctx('alice');
    const b = writeBatch(db);
    b.set(doc(db, 'notices/new1'), { title: 't', ...ALICE, date: '2026.8.6', timestamp: now(), pinned: false });
    b.set(doc(db, 'traffic/alice'), { ...TODAY, noticeCount: 1 });
    return b.commit();
});
await check('AO-2', '부원 댓글 작성(쿼터 배치 포함)', 'block', async () => {
    const db = ctx('alice');
    const b = writeBatch(db);
    b.set(doc(db, 'notices/n1/comments/c2'), { content: '댓글2', ...ALICE, date: '2026.8.6', timestamp: now() });
    b.set(doc(db, 'traffic/alice'), { ...TODAY, commentCount: 1 });
    return b.commit();
});
await check('AO-3', '부원 본인 댓글 수정', 'block', () =>
    updateDoc(doc(ctx('alice'), 'notices/n1/comments/c1'), { content: '수정' }));
await check('AO-4', '부원 하트 누르기', 'block', () =>
    setDoc(doc(ctx('alice'), 'notices/n1/likes/alice'), { uid: 'alice', timestamp: now() }));
await check('AO-5', '부원 FAQ 질문 작성', 'block', async () => {
    const db = ctx('alice');
    const b = writeBatch(db);
    b.set(doc(db, 'faqs/f2'), { title: 'q', content: 'c', ...ALICE, date: '2026.8.6', timestamp: now() });
    b.set(doc(db, 'traffic/alice'), { ...TODAY, faqQuestionCount: 1 });
    return b.commit();
});
await check('AO-6', '부원 본인 소개글(users) 수정', 'block', () =>
    updateDoc(doc(ctx('alice'), 'users/alice'), { description: '소개' }));
await check('AO-7', '신규 가입(users 문서 생성)', 'block', () =>
    setDoc(doc(ctx('newbie'), 'users/newbie'), { uid: 'newbie', id: 'newbie1', batch: '44기', name: '새내기', role: 'general' }));
await check('AO-8', '부원 공개 프로필 수정', 'block', () =>
    setDoc(doc(ctx('alice'), 'memberProfiles/alice'), { uid: 'alice', name: '앨리스맨', batch: '42기', role: 'member', description: '변경' }));
await check('AO-9', '부원 traffic 단독 쓰기', 'block', () =>
    setDoc(doc(ctx('alice'), 'traffic/alice'), { ...TODAY, noticeCount: 1 }));
await check('AO-10', '부원 본인 공지 제목 수정', 'block', () =>
    updateDoc(doc(ctx('alice'), 'notices/n1'), { title: '바꿈' }));
await check('AO-11', '부원 본인 공지 본문 수정', 'block', () =>
    setDoc(doc(ctx('alice'), 'notices/n1/content/main'), { content: '바꿈', files: [] }));
await check('AO-12', '부원 usernames 수정', 'block', () =>
    setDoc(doc(ctx('alice'), 'usernames/alice1'), { uid: 'alice', batch: '42기', name: '앨리스맨' }),
    async (db) => setDoc(doc(db, 'usernames/alice1'), { uid: 'alice', batch: '42기', name: '앨리스맨' }));

console.log('\n=== AO : 관리자·열람·삭제는 계속 동작 ===');
await check('AO-20', '[정상] 관리자 공지 작성 → 본문 작성', 'allow', async () => {
    const db = ctx('admin1');
    await setDoc(doc(db, 'notices/a1'), { title: 't', ...ADMIN, date: '2026.8.6', timestamp: now(), pinned: false });
    return setDoc(doc(db, 'notices/a1/content/main'), { content: '본문', files: [] });
});
await check('AO-21', '[정상] 관리자 댓글 작성', 'allow', () =>
    setDoc(doc(ctx('admin1'), 'notices/n1/comments/ca'), { content: '관리자 댓글', ...ADMIN, date: '2026.8.6', timestamp: now() }));
await check('AO-22', '[정상] 관리자 FAQ 답변', 'allow', () =>
    setDoc(doc(ctx('admin1'), 'faqs/f1/answers/a1'), { content: '답변', ...ADMIN, date: '2026.8.6', timestamp: now() }));
await check('AO-23', '[정상] 관리자 하트', 'allow', () =>
    setDoc(doc(ctx('admin1'), 'notices/n1/likes/admin1'), { uid: 'admin1', timestamp: now() }));
await check('AO-24', '[정상] 관리자가 부원 등급 변경', 'allow', () =>
    updateDoc(doc(ctx('admin1'), 'users/alice'), { role: 'honored' }));
await check('AO-25', '[정상] 비로그인 방문자 공지·본문·댓글 열람', 'allow', async () => {
    const db = anon();
    await getDoc(doc(db, 'notices/n1'));
    await getDoc(doc(db, 'notices/n1/content/main'));
    return getDocs(collection(db, 'notices/n1/comments'));
});
await check('AO-26', '[정상] 부원이 본인 공지 삭제(데이터 줄이기는 허용)', 'allow', () =>
    deleteDoc(doc(ctx('alice'), 'notices/n1')));
await check('AO-27', '[정상] 경고 확인 표시(sanctions ack)', 'allow', () =>
    updateDoc(doc(ctx('alice'), 'sanctions/alice'), { hasUnseenWarning: false }));
await check('AO-28', '[정상] 비로그인 방문자 FAQ 열람', 'allow', () => getDoc(doc(anon(), 'faqs/f1')));

console.log('\n=== CH : 관리자 분할 첨부 조각 ===');
await check('CH-1', '[정상] 관리자가 900KB 조각 작성', 'allow', () =>
    setDoc(doc(ctx('admin1'), 'notices/n2/chunks/AbC123_0'), { data: bytes(921600) }));
await check('CH-2', '[정상] 관리자가 마지막 순번(11) 조각 작성', 'allow', () =>
    setDoc(doc(ctx('admin1'), 'notices/n2/chunks/AbC123_11'), { data: bytes(100) }));
await check('CH-3', '부원이 조각 작성', 'block', () =>
    setDoc(doc(ctx('alice'), 'notices/n1/chunks/AbC123_0'), { data: bytes(100) }));
await check('CH-4', '비로그인 조각 작성', 'block', () =>
    setDoc(doc(anon(), 'notices/n2/chunks/AbC123_0'), { data: bytes(100) }));
await check('CH-5', '관리자라도 1,000,000바이트 초과 조각', 'block', () =>
    setDoc(doc(ctx('admin1'), 'notices/n2/chunks/AbC123_0'), { data: bytes(1000001) }));
await check('CH-6', '조각에 다른 필드 주입', 'block', () =>
    setDoc(doc(ctx('admin1'), 'notices/n2/chunks/AbC123_0'), { data: bytes(10), note: 'x' }));
await check('CH-7', '조각 data가 bytes가 아닌 문자열', 'block', () =>
    setDoc(doc(ctx('admin1'), 'notices/n2/chunks/AbC123_0'), { data: 'data:text/html;base64,AAA=' }));
await check('CH-8', '조각 ID 형식 위반(순번 12)', 'block', () =>
    setDoc(doc(ctx('admin1'), 'notices/n2/chunks/AbC123_12'), { data: bytes(10) }));
await check('CH-9', '조각 ID 형식 위반(fileId에 특수문자)', 'block', () =>
    setDoc(doc(ctx('admin1'), 'notices/n2/chunks/ab-c_0'), { data: bytes(10) }));
await check('CH-10', '이미 올린 조각 덮어쓰기(update)', 'block', () =>
    setDoc(doc(ctx('admin1'), 'notices/n2/chunks/fileA_0'), { data: bytes(20) }));
await check('CH-11', '[정상] 비로그인 방문자 공지 조각 열람', 'allow', () =>
    getDoc(doc(anon(), 'notices/n2/chunks/fileA_0')));
await check('CH-12', '[정상] 비로그인 방문자 진행 중 이벤트 조각 열람', 'allow', () =>
    getDoc(doc(anon(), 'events/live/chunks/fileB_0')));
await check('CH-13', '비로그인 방문자 마감된 이벤트 조각 열람', 'block', () =>
    getDoc(doc(anon(), 'events/done/chunks/fileC_0')));
await check('CH-14', '[정상] 관리자는 마감된 이벤트 조각도 열람', 'allow', () =>
    getDoc(doc(ctx('admin1'), 'events/done/chunks/fileC_0')));
await check('CH-15', '[정상] 관리자 조각 삭제', 'allow', () =>
    deleteDoc(doc(ctx('admin1'), 'notices/n2/chunks/fileA_0')));
await check('CH-16', '부원이 남의 글 조각 삭제', 'block', () =>
    deleteDoc(doc(ctx('alice'), 'notices/n2/chunks/fileA_0')));
await check('CH-17', '[정상] 관리자가 남긴 조각 목록 조회(삭제 준비)', 'allow', () =>
    getDocs(collection(ctx('admin1'), 'notices/n2/chunks')));

console.log('\n=== CF : 본문의 분할 첨부 항목 검증 ===');
const adminContent = (files) => () => setDoc(doc(ctx('admin1'), 'notices/n2/content/main'), { content: '본문', files });
await check('CF-1', '[정상] 관리자 본문에 9MB 분할 항목', 'allow', adminContent([chunked()]));
await check('CF-2', '[정상] 관리자 본문에 10MB 정확히', 'allow', adminContent([chunked({ fileSize: 10485760, chunkCount: 12 })]));
await check('CF-3', '[정상] 인라인 + 분할 혼합', 'allow', adminContent([
    { fileName: 'a.png', fileSize: 3, fileData: 'data:image/png;base64,AAA=' }, chunked(),
]));
await check('CF-4', '10MB 초과 분할 항목', 'block', adminContent([chunked({ fileSize: 10485761 })]));
await check('CF-5', '조각 수 13개', 'block', adminContent([chunked({ chunkCount: 13 })]));
await check('CF-6', '분할 항목 MIME이 text/html', 'block', adminContent([chunked({ mime: 'text/html' })]));
await check('CF-7', '분할 항목 MIME이 image/svg+xml; charset', 'block', adminContent([chunked({ mime: 'image/svg+xml; charset=utf-8' })]));
await check('CF-8', '분할 항목 확장자 .html', 'block', adminContent([chunked({ fileName: 'x.html' })]));
await check('CF-9', '분할 항목 이름에 RTL override', 'block', adminContent([chunked({ fileName: 'abc‮fdp.exe.pdf' })]));
await check('CF-10', '분할 항목에 정의되지 않은 필드(url)', 'block', adminContent([chunked({ url: 'javascript:alert(1)' })]));
await check('CF-11', '분할 항목 fileId 형식 위반', 'block', adminContent([chunked({ fileId: '../x' })]));
await check('CF-12', '분할 항목 fileSize 0', 'block', adminContent([chunked({ fileSize: 0 })]));
await check('CF-13', '첨부 11개', 'block', adminContent(Array.from({ length: 11 }, (_, i) => chunked({ fileId: 'F' + i }))));
await check('CF-14', '[정상] 이벤트 본문에도 분할 항목', 'allow', () =>
    setDoc(doc(ctx('admin1'), 'events/live/content/main'), { content: '본문', files: [chunked()] }));

await testEnv.cleanup();

const failed = results.filter((r) => !r.ok);
console.log('\n' + '='.repeat(64));
console.log(`총 ${results.length}건 / 통과 ${results.length - failed.length} / 미통과 ${failed.length}`);
if (failed.length) {
    console.log('\n미통과:');
    for (const f of failed) console.log(`  [${f.id}] ${f.desc} → 기대 ${f.expect} 였으나 ${f.actual}`);
}
process.exit(failed.length ? 1 : 0);
