import { db, auth as firebaseAuth } from './firebase-config.js';
import { readTrafficState, withinLimit, currentCount, stageQuota } from './traffic.js';
import {
    collection,
    doc,
    onSnapshot,
    query,
    addDoc,
    orderBy,
    getDocs,
    deleteDoc,
    writeBatch
} from "firebase/firestore";
import { ITEMS_PER_PAGE, formatAuthorBatchName, getByteLength, iconLabel } from './utils.js';
import { reportListLoadError } from './loaderror.js';
import { pushDetailUrl, leaveDetailUrl, bindDetailRoute } from './detailroute.js';
import { pollCachedList, createListOverlay } from './listCache.js';
import { loggedInUser } from './state.js';
import { renderLikeWidget } from './likes.js';
import { emit, EVENTS } from './bus.js';
import { isUnread, createNewBadge } from './unread.js';

let faqs = [];
let displayFaqsGlobal = [];
let currentFaqDocId = null;
let openFaqId = null; // 지금 상세 모달에 열려 있는 질문(닫혀 있으면 null)
let faqAnswersSnapshotListener = null;
let faqLikeUnsub = null;
let currentFaqPage = 1;
// 내가 방금 쓴·지운 질문을 캐시 목록보다 먼저 화면에 반영한다(listCache.js).
const faqOverlay = createListOverlay();

export async function addFaqQuestion() {
    if (!loggedInUser) return alert('로그인이 필요합니다.');
    const titleInput = document.getElementById('faq-title-input');
    const contentInput = document.getElementById('faq-question-input');
    const title = titleInput?.value.trim();
    const content = contentInput?.value.trim();

    if (!title) return alert('질문 제목을 입력해 주세요.');
    if (!content) return alert('질문 내용을 입력해 주세요.');
    if (title.length > 50) {
        alert('❌ [길이 제한] FAQ 제목은 50자 이내로 입력해 주세요.');
        return;
    }

    const bytes = getByteLength(content);
    if (bytes > 3000) {
        alert(`❌ [바이트 초과] FAQ 질문은 3000바이트 이내로만 작성할 수 있습니다. (현재: ${bytes}바이트)`);
        return;
    }

    const uid = firebaseAuth.currentUser?.uid;
    const isAdmin = loggedInUser.role === 'admin';
    let trafficState = null;
    if (!isAdmin) {
        trafficState = await readTrafficState(uid);
        if (!trafficState.ok) {
            alert('⚠️ 작성 가능 여부를 확인하는 중 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.\n(' + (trafficState.message || '') + ')');
            return;
        }
        if (!withinLimit(trafficState, 'faqQuestionCount', 1, 1)) {
            alert(`❌ [작성 제한] 오늘은 이미 FAQ 질문을 등록했습니다. 하루 최대 1회만 가능합니다. (현재 누적: ${currentCount(trafficState, 'faqQuestionCount')}회)`);
            return;
        }
    }

    const date = new Date().toLocaleDateString('ko-KR').replace(/\. /g, '.').replace(/\.$/, '');
    const newFaq = {
        title,
        content,
        authorName: loggedInUser.name,
        authorBatch: loggedInUser.batch,
        authorRole: loggedInUser.role,
        authorId: uid,
        date,
        timestamp: Date.now()
    };
    try {
        const batch = writeBatch(db);
        const faqRef = doc(collection(db, 'faqs'));
        batch.set(faqRef, newFaq);
        if (!isAdmin) stageQuota(batch, uid, trafficState, { faqQuestionCount: 1 });
        await batch.commit();
        if (titleInput) titleInput.value = '';
        if (contentInput) contentInput.value = '';
        currentFaqPage = 1;
        faqOverlay.upsert({ ...newFaq, docId: faqRef.id });
        faqs = faqOverlay.apply(faqs);
        renderFaqs();
        emit(EVENTS.FAQS_CHANGED, faqs);
        alert('FAQ 질문이 등록되었습니다.');
    } catch (err) {
        alert('FAQ 질문 등록에 실패했습니다: ' + err.message);
    }
}

function renderFaqs() {
    const list = document.getElementById('faq-list');
    if (!list) return;
    displayFaqsGlobal = [...faqs].sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
    renderFaqPage(currentFaqPage);
}

function renderFaqPage(pageNum) {
    const list = document.getElementById('faq-list');
    if (!list) return;
    list.innerHTML = '';

    const startIdx = (pageNum - 1) * ITEMS_PER_PAGE;
    const endIdx = startIdx + ITEMS_PER_PAGE;
    const slicedFaqs = displayFaqsGlobal.slice(startIdx, endIdx);

    slicedFaqs.forEach((faq, index) => {
        const tr = document.createElement('tr');
        const questionTd = document.createElement('td');
        questionTd.className = 'clickable-td';
        questionTd.textContent = faq.title || faq.question || '';
        if (isUnread('faq', faq.timestamp)) questionTd.appendChild(createNewBadge());
        questionTd.addEventListener('click', () => viewFaq(startIdx + index));
        tr.appendChild(questionTd);

        const authorTd = document.createElement('td');
        authorTd.style.color = 'var(--text-secondary)';
        authorTd.style.fontSize = '0.95rem';
        authorTd.textContent = formatAuthorBatchName(faq);
        tr.appendChild(authorTd);

        const dateTd = document.createElement('td');
        dateTd.style.color = 'var(--text-secondary)';
        dateTd.style.fontSize = '0.95rem';
        dateTd.textContent = faq.date || '';
        tr.appendChild(dateTd);

        list.appendChild(tr);
    });
    renderFaqPaginationControls();
}

function renderFaqPaginationControls() {
    const container = document.getElementById('faq-pagination-controls');
    if (!container) return;
    container.innerHTML = '';

    const totalPages = Math.ceil(displayFaqsGlobal.length / ITEMS_PER_PAGE);
    if (totalPages <= 1) return;

    const PAGE_BLOCK_SIZE = 10;
    const currentBlock = Math.ceil(currentFaqPage / PAGE_BLOCK_SIZE);
    const startPage = (currentBlock - 1) * PAGE_BLOCK_SIZE + 1;
    const endPage = Math.min(startPage + PAGE_BLOCK_SIZE - 1, totalPages);

    if (startPage > 1) {
        const prevBtn = document.createElement('button');
        prevBtn.innerText = '이전';
        prevBtn.type = 'button';
        prevBtn.className = 'page-btn';
        prevBtn.onclick = () => changeFaqPage(startPage - 1);
        container.appendChild(prevBtn);
    }

    for (let i = startPage; i <= endPage; i++) {
        const btn = document.createElement('button');
        btn.innerText = `${i}`;
        btn.type = 'button';
        btn.className = `page-btn ${i === currentFaqPage ? 'active' : ''}`;
        btn.onclick = () => changeFaqPage(i);
        container.appendChild(btn);
    }

    if (endPage < totalPages) {
        const nextBtn = document.createElement('button');
        nextBtn.innerText = '다음';
        nextBtn.type = 'button';
        nextBtn.className = 'page-btn';
        nextBtn.onclick = () => changeFaqPage(endPage + 1);
        container.appendChild(nextBtn);
    }
}

export function changeFaqPage(pageNum) {
    currentFaqPage = pageNum;
    renderFaqPage(currentFaqPage);
}

function viewFaq(index) {
    openFaqDetail(displayFaqsGlobal[index]);
}

// docId로 바로 상세를 연다 (홈 대시보드 / 통합 검색 진입점).
export function openFaqById(docId) {
    openFaqDetail(faqs.find((f) => f.docId === docId));
}

function openFaqDetail(faq) {
    if (!faq) return;
    currentFaqDocId = faq.docId;
    openFaqId = faq.docId;
    pushDetailUrl('faq', faq.docId);

    const title = document.getElementById('faq-modal-title');
    const author = document.getElementById('faq-modal-author');
    const date = document.getElementById('faq-modal-date');
    const text = document.getElementById('faq-modal-text');

    if (title) title.innerText = faq.title || faq.question || '';
    if (author) {
        author.innerHTML = '';
        author.appendChild(iconLabel('author', formatAuthorBatchName(faq)));
    }
    if (date) {
        date.innerHTML = '';
        date.appendChild(iconLabel('calendar', faq.date || '', { muted: true }));
    }
    if (text) text.innerText = faq.content || faq.question || '';

    const answerWriteContainer = document.getElementById('faq-answer-write-container');
    const answerGuestMessage = document.getElementById('faq-answer-guest-message');
    const canAnswer = !!loggedInUser && ['member', 'admin'].includes(loggedInUser.role);
    if (answerWriteContainer) answerWriteContainer.style.display = canAnswer ? 'block' : 'none';
    if (answerGuestMessage) answerGuestMessage.style.display = canAnswer ? 'none' : 'block';

    // 공지/이벤트와 달리 FAQ는 관리자뿐 아니라 부원도 삭제(모더레이션) 권한을 가진다.
    const deleteBtn = document.getElementById('faq-modal-delete-btn');
    if (deleteBtn) deleteBtn.style.display = canAnswer ? 'block' : 'none';

    if (faqLikeUnsub) { faqLikeUnsub(); faqLikeUnsub = null; }
    faqLikeUnsub = renderLikeWidget(document.getElementById('faq-like-mount'), ['faqs', faq.docId]);

    if (faqAnswersSnapshotListener) faqAnswersSnapshotListener();
    faqAnswersSnapshotListener = onSnapshot(
        query(collection(doc(db, 'faqs', faq.docId), 'answers'), orderBy('timestamp', 'asc')),
        (snapshot) => {
            const list = document.getElementById('faq-answer-list');
            if (!list) return;
            list.innerHTML = '';
            if (snapshot.empty) {
                const emptyState = document.createElement('div');
                emptyState.style.color = 'var(--text-secondary)';
                emptyState.style.textAlign = 'center';
                emptyState.style.fontStyle = 'italic';
                emptyState.style.fontSize = '0.85rem';
                emptyState.style.padding = '1rem 0';
                emptyState.textContent = '등록된 답변이 없습니다.';
                list.appendChild(emptyState);
                return;
            }
            snapshot.forEach((docSnap) => {
                const answer = docSnap.data();
                const item = document.createElement('div');
                item.className = 'comment-item';
                const header = document.createElement('div');
                header.className = 'comment-header';
                const authorSpan = document.createElement('span');
                authorSpan.style.color = '#fff';
                authorSpan.style.fontWeight = '700';
                authorSpan.textContent = formatAuthorBatchName(answer);
                const dateSpan = document.createElement('span');
                dateSpan.textContent = answer.date || '';
                header.appendChild(authorSpan);
                header.appendChild(dateSpan);
                const body = document.createElement('div');
                body.className = 'comment-body';
                body.textContent = answer.content || '';
                item.appendChild(header);
                item.appendChild(body);
                list.appendChild(item);
            });
        }
    );

    const faqModal = document.getElementById('faq-modal');
    if (faqModal) faqModal.style.display = 'flex';
}

export async function addFaqAnswer() {
    if (!loggedInUser) return alert('로그인이 필요합니다.');
    if (!['member', 'admin'].includes(loggedInUser.role)) return alert('부원 및 관리자만 답변을 작성할 수 있습니다.');
    const input = document.getElementById('faq-answer-input');
    const content = input?.value.trim();
    if (!content) return alert('답변 내용을 입력해 주세요.');

    const bytes = getByteLength(content);
    if (bytes > 1000) {
        alert(`❌ [바이트 초과] FAQ 답변은 1000바이트 이내로만 작성할 수 있습니다. (현재: ${bytes}바이트)`);
        return;
    }

    const answersRef = collection(doc(db, 'faqs', currentFaqDocId), 'answers');
    const existingAnswers = await getDocs(answersRef);
    if (existingAnswers.size >= 2) {
        alert('❌ [답변 제한] 이 질문에는 이미 답변이 2개 등록되어 있습니다.');
        return;
    }

    const date = new Date().toLocaleDateString('ko-KR').replace(/\. /g, '.').replace(/\.$/, '');
    await addDoc(answersRef, {
        content,
        authorName: loggedInUser.name,
        authorBatch: loggedInUser.batch,
        authorRole: loggedInUser.role,
        authorId: firebaseAuth.currentUser?.uid,
        date,
        timestamp: Date.now()
    });
    if (input) input.value = '';
    alert('답변이 등록되었습니다.');
}

export async function deleteCurrentFaq() {
    if (!loggedInUser || !['member', 'admin'].includes(loggedInUser.role)) {
        return alert('부원 및 관리자만 FAQ를 삭제할 수 있습니다.');
    }
    if (!confirm('정말 이 FAQ 질문을 삭제 처리 하시겠습니까? 복구가 불가합니다.')) return;
    if (!currentFaqDocId) return;
    try {
        const deletedId = currentFaqDocId;
        await deleteDoc(doc(db, 'faqs', deletedId));
        faqOverlay.remove(deletedId);
        faqs = faqOverlay.apply(faqs);
        renderFaqs();
        emit(EVENTS.FAQS_CHANGED, faqs);
        alert('성공적으로 FAQ가 영구 제거되었습니다.');
        closeFaq();
    } catch (err) {
        alert('FAQ 삭제에 실패했습니다: ' + err.message);
    }
}

// 모달만 닫는다(주소는 그대로). 뒤로 가기처럼 주소가 먼저 바뀐 경우에 쓴다.
function closeFaqModal() {
    const faqModal = document.getElementById('faq-modal');
    if (faqModal) faqModal.style.display = 'none';
    if (faqAnswersSnapshotListener) faqAnswersSnapshotListener();
    if (faqLikeUnsub) { faqLikeUnsub(); faqLikeUnsub = null; }
    openFaqId = null;
}

// 닫기 버튼·삭제 후: 모달을 닫고 주소도 목록(/faq)으로 되돌린다.
export function closeFaq() {
    closeFaqModal();
    leaveDetailUrl('faq');
}

// /faq/<docId> 주소와 상세 모달을 연결한다(detailroute.js 참고).
const faqRoute = bindDetailRoute({
    section: 'faq',
    findById: (id) => faqs.find((f) => f.docId === id),
    open: (faq) => openFaqDetail(faq),
    closeQuietly: closeFaqModal,
    openId: () => openFaqId,
});

// 현재 메모리에 올라와 있는 FAQ 목록(읽기 전용 사본).
export function getFaqs() {
    return faqs.slice();
}

// [DDoS 대응] notice.js와 같은 이유로 onSnapshot 직결 대신 캐시 폴링으로 바꿨다.
// 자세한 배경은 listCache.js 참고.
export function listenFaqs() {
    pollCachedList('/api/list-faqs', (data) => {
        faqs = faqOverlay.apply(data, { fromServer: true });
        renderFaqs();
        emit(EVENTS.FAQS_CHANGED, faqs);
        faqRoute.dataLoaded();
    }, (err) => reportListLoadError('FAQ', err));
}
