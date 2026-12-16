import { db, auth as firebaseAuth } from './firebase-config.js';
import { readTrafficState, withinLimit, stageQuota } from './traffic.js';
import {
    collection,
    doc,
    getDoc,
    setDoc,
    onSnapshot,
    query,
    addDoc,
    deleteDoc,
    orderBy,
    writeBatch
} from "firebase/firestore";
import { ITEMS_PER_PAGE, formatAuthorLabel, getByteLength, linkifyText, uiIcon, iconLabel } from './utils.js';
import { prepareAttachments, uploadAttachments, countChunks, deletePostTree, renderAttachmentList, renderAttachmentPreviews, deleteAttachmentChunks } from './attachments.js';
import { pushDetailUrl, leaveDetailUrl, bindDetailRoute } from './detailroute.js';
import { reportListLoadError } from './loaderror.js';
import { pollCachedList, createListOverlay } from './listCache.js';
import { loggedInUser, ensureAdminAction } from './state.js';
import { renderLikeWidget } from './likes.js';
import { serverNow, isClockOutOfSync } from './clock.js';
import { emit, EVENTS } from './bus.js';
import { isUnread, createNewBadge } from './unread.js';

let events = [];
let displayEventsGlobal = [];
let currentEventDocId = null;
let openEventId = null; // 지금 상세 모달에 열려 있는 이벤트(닫혀 있으면 null)
let eventCommentsListener = null;
let eventLikeUnsub = null;
let currentEventPage = 1;
// 내가 방금 쓴·지운 이벤트를 캐시 목록보다 먼저 화면에 반영한다(listCache.js).
const eventOverlay = createListOverlay();

function refreshEventsLocally() {
    events = eventOverlay.apply(events);
    renderEvents();
    emit(EVENTS.EVENTS_CHANGED, events);
}

// 목록에 렌더된 타이머 셀들을 매초 갱신하기 위한 목록.
let timerCells = [];
let timerInterval = null;

function formatRemaining(ms) {
    if (ms <= 0) return '마감됨';
    const totalSec = Math.floor(ms / 1000);
    const d = Math.floor(totalSec / 86400);
    const h = Math.floor((totalSec % 86400) / 3600);
    const m = Math.floor((totalSec % 3600) / 60);
    const s = totalSec % 60;
    if (d > 0) return `${d}일 ${h}시간`;
    if (h > 0) return `${h}시간 ${m}분`;
    if (m > 0) return `${m}분 ${s}초`;
    return `${s}초`;
}

function updateTimerCells() {
    const now = serverNow();
    timerCells.forEach(({ el, deadline }) => {
        const remaining = deadline - now;
        el.textContent = formatRemaining(remaining);
        el.classList.toggle('event-timer-expired', remaining <= 0);
    });
}

// 이벤트 열람 가능 여부(클라이언트 예비 판정). 최종 판정은 서버 규칙이 한다.
function canViewExpired(ev) {
    if (!loggedInUser) return false;
    if (loggedInUser.role === 'admin') return true;
    return firebaseAuth.currentUser?.uid === ev.authorId;
}

export async function addEvent() {
    const titleInput = document.getElementById('event-post-title');
    const contentInput = document.getElementById('event-post-content');
    const deadlineInput = document.getElementById('event-deadline-input');
    const fileInput = document.getElementById('event-post-file');

    const title = titleInput?.value.trim();
    const content = contentInput?.value.trim();
    const deadlineRaw = deadlineInput?.value;
    if (!title || !content) return alert('제목과 내용을 빠짐없이 기입해 주세요.');
    if (!deadlineRaw) return alert('마감 기한(날짜와 시간)을 지정해 주세요.');
    if (!loggedInUser) return alert('인증 세션이 만료되었습니다.');

    if (isClockOutOfSync()) {
        alert('⚠️ 기기 시계가 실제 시각과 20분 이상 차이납니다. 마감 타이머의 정확성을 위해 기기 시간을 자동 설정으로 맞춘 뒤 다시 시도해 주세요.');
        return;
    }

    const deadline = new Date(deadlineRaw).getTime();
    if (!Number.isFinite(deadline)) return alert('마감 기한 형식이 올바르지 않습니다.');
    if (deadline <= serverNow()) return alert('마감 기한은 현재 시각 이후여야 합니다.');

    const uid = firebaseAuth.currentUser?.uid;
    const isAdmin = loggedInUser.role === 'admin';

    let trafficState = null;
    if (!isAdmin) {
        const contentBytes = getByteLength(content);
        if (contentBytes > 2000) {
            alert(`❌ [바이트 초과] 이벤트 본문 크기가 2000바이트를 초과하여 게시할 수 없습니다. (현재: ${contentBytes}바이트)`);
            return;
        }

        trafficState = await readTrafficState(uid);
        if (!trafficState.ok) {
            alert('⚠️ 작성 가능 여부를 확인하는 중 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.\n(' + (trafficState.message || '') + ')');
            return;
        }
        if (!withinLimit(trafficState, 'eventCount', 1, 5)) {
            alert('❌ [작성 빈도 제한] 하루 최대 이벤트 작성 한도(5회)를 초과하여 차단되었습니다.');
            return;
        }
    }

    const prepared = await prepareAttachments(fileInput?.files, { role: loggedInUser.role, trafficState });
    if (!prepared.ok) {
        alert(prepared.message);
        return;
    }
    const { items: attachmentItems, totalNewSize } = prepared;

    const date = new Date().toLocaleDateString('ko-KR').replace(/\. /g, '.').replace(/\.$/, '');
    // 목록 카드(항상 읽기 가능) — 본문은 별도 문서에 넣어 마감 후 서버가 막는다.
    const eventCard = {
        title,
        authorName: loggedInUser.name,
        authorBatch: loggedInUser.batch,
        authorRole: loggedInUser.role,
        authorId: uid,
        date,
        deadline,
        timestamp: Date.now()
    };

    const submitBtn = document.querySelector('[data-action="event-add"]');
    const submitLabel = submitBtn?.textContent;
    const totalChunks = countChunks(attachmentItems);
    if (submitBtn) submitBtn.disabled = true;
    const eventRef = doc(collection(db, 'events'));
    let cardCommitted = false;
    let chunksWritten = false;
    try {
        // 1) 관리자 대용량 첨부의 분할 조각을 먼저 올린다(실패 시 자동 정리).
        if (totalChunks > 0 && submitBtn) submitBtn.textContent = `첨부 업로드 중... (0/${totalChunks})`;
        const fileEntries = await uploadAttachments(['events', eventRef.id], attachmentItems, (done, total) => {
            if (submitBtn) submitBtn.textContent = `첨부 업로드 중... (${done}/${total})`;
        });
        chunksWritten = totalChunks > 0;
        if (submitBtn) submitBtn.textContent = '게시하는 중...';

        // 2) 카드와 카운터는 한 배치로 원자적으로 쓴다(규칙이 getAfter로 대조).
        // 3) 본문은 부모 카드가 커밋된 뒤에 써야 한다 — 본문 규칙이 부모 문서를
        //    get()으로 읽어 작성자를 확인하므로 같은 배치에 넣으면 아직 없는 것으로 보인다.
        const batch = writeBatch(db);
        batch.set(eventRef, eventCard);
        if (!isAdmin) {
            const deltas = { eventCount: 1 };
            if (totalNewSize > 0) deltas.uploadBytes = totalNewSize;
            stageQuota(batch, uid, trafficState, deltas);
        }
        await batch.commit();
        cardCommitted = true;

        await setDoc(doc(db, 'events', eventRef.id, 'content', 'main'), {
            content,
            files: fileEntries
        });
        if (titleInput) titleInput.value = '';
        if (contentInput) contentInput.value = '';
        if (deadlineInput) deadlineInput.value = '';
        if (fileInput) fileInput.value = '';
        currentEventPage = 1;
        eventOverlay.upsert({ ...eventCard, docId: eventRef.id });
        refreshEventsLocally();
        alert('이벤트가 성공적으로 등록되었습니다.');
    } catch (err) {
        // 본문까지 쓰지 못했으면 반쯤 만들어진 글(빈 카드·남은 조각)을 치운다.
        if (cardCommitted) {
            await deletePostTree('events', eventRef.id).catch(() => {});
        } else if (chunksWritten) {
            await deleteAttachmentChunks(['events', eventRef.id]).catch(() => {});
        }
        alert('작성 실패 (파일 용량이 너무 크거나 서버 통신 오류입니다): ' + err.message);
    } finally {
        if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.textContent = submitLabel;
        }
    }
}

export function renderEvents() {
    const list = document.getElementById('event-list');
    if (!list) return;
    displayEventsGlobal = [...events].sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));
    renderEventPage(currentEventPage);
}

function renderEventPage(pageNum) {
    const list = document.getElementById('event-list');
    if (!list) return;
    list.innerHTML = '';
    timerCells = [];

    const startIdx = (pageNum - 1) * ITEMS_PER_PAGE;
    const endIdx = startIdx + ITEMS_PER_PAGE;
    const slicedEvents = displayEventsGlobal.slice(startIdx, endIdx);

    slicedEvents.forEach((ev, index) => {
        const tr = document.createElement('tr');

        const titleTd = document.createElement('td');
        titleTd.className = 'clickable-td';
        titleTd.textContent = `${ev.title || ''}`;
        if (isUnread('event', ev.timestamp)) titleTd.appendChild(createNewBadge());
        titleTd.addEventListener('click', () => viewEvent(startIdx + index));
        tr.appendChild(titleTd);

        const authorTd = document.createElement('td');
        authorTd.style.color = 'var(--text-secondary)';
        authorTd.style.fontSize = '0.95rem';
        authorTd.textContent = formatAuthorLabel(ev);
        tr.appendChild(authorTd);

        const timerTd = document.createElement('td');
        timerTd.className = 'event-timer-cell';
        timerTd.style.fontSize = '0.95rem';
        const remaining = (ev.deadline || 0) - serverNow();
        timerTd.textContent = formatRemaining(remaining);
        timerTd.classList.toggle('event-timer-expired', remaining <= 0);
        tr.appendChild(timerTd);
        timerCells.push({ el: timerTd, deadline: ev.deadline || 0 });

        const dateTd = document.createElement('td');
        dateTd.style.color = 'var(--text-secondary)';
        dateTd.style.fontSize = '0.95rem';
        dateTd.textContent = ev.date || '';
        tr.appendChild(dateTd);

        list.appendChild(tr);
    });
    renderEventPaginationControls();
}

function renderEventPaginationControls() {
    const container = document.getElementById('event-pagination-controls');
    if (!container) return;
    container.innerHTML = '';

    const totalPages = Math.ceil(displayEventsGlobal.length / ITEMS_PER_PAGE);
    if (totalPages <= 1) return;

    const PAGE_BLOCK_SIZE = 10;
    const currentBlock = Math.ceil(currentEventPage / PAGE_BLOCK_SIZE);
    const startPage = (currentBlock - 1) * PAGE_BLOCK_SIZE + 1;
    const endPage = Math.min(startPage + PAGE_BLOCK_SIZE - 1, totalPages);

    if (startPage > 1) {
        const prevBtn = document.createElement('button');
        prevBtn.innerText = '이전';
        prevBtn.type = 'button';
        prevBtn.className = 'page-btn';
        prevBtn.onclick = () => changeEventPage(startPage - 1);
        container.appendChild(prevBtn);
    }

    for (let i = startPage; i <= endPage; i++) {
        const btn = document.createElement('button');
        btn.innerText = `${i}`;
        btn.type = 'button';
        btn.className = `page-btn ${i === currentEventPage ? 'active' : ''}`;
        btn.onclick = () => changeEventPage(i);
        container.appendChild(btn);
    }

    if (endPage < totalPages) {
        const nextBtn = document.createElement('button');
        nextBtn.innerText = '다음';
        nextBtn.type = 'button';
        nextBtn.className = 'page-btn';
        nextBtn.onclick = () => changeEventPage(endPage + 1);
        container.appendChild(nextBtn);
    }
}

export function changeEventPage(pageNum) {
    currentEventPage = pageNum;
    renderEventPage(currentEventPage);
}

async function viewEvent(index) {
    return openEventDetail(displayEventsGlobal[index]);
}

// docId로 바로 상세를 연다 (홈 대시보드 / 통합 검색 진입점).
export async function openEventById(docId) {
    return openEventDetail(events.find((ev) => ev.docId === docId));
}

async function openEventDetail(ev) {
    if (!ev) return false;

    const expired = (ev.deadline || 0) - serverNow() <= 0;
    if (expired && !canViewExpired(ev)) {
        alert('⛔ 마감된 이벤트입니다. 내용을 확인할 수 없습니다.');
        return false;
    }

    currentEventDocId = ev.docId;
    openEventId = ev.docId;
    pushDetailUrl('event', ev.docId);

    const modalTitle = document.getElementById('event-modal-title');
    const modalAuthor = document.getElementById('event-modal-author');
    const modalDate = document.getElementById('event-modal-date');
    const modalDeadline = document.getElementById('event-modal-deadline');
    const modalText = document.getElementById('event-modal-text');
    const modalDeleteBtn = document.getElementById('event-modal-delete-btn');
    const fileBox = document.getElementById('event-modal-file-box');
    const fileListContainer = document.getElementById('event-modal-file-list');

    if (modalTitle) modalTitle.innerText = ev.title || '';
    if (modalAuthor) {
        modalAuthor.innerHTML = '';
        modalAuthor.appendChild(iconLabel('author', formatAuthorLabel(ev)));
    }
    if (modalDate) {
        modalDate.innerHTML = '';
        modalDate.appendChild(iconLabel('calendar', ev.date || '', { muted: true }));
    }
    if (modalDeadline) {
        const deadlineDate = new Date(ev.deadline || 0);
        const deadlineStr = deadlineDate.toLocaleString('ko-KR');
        modalDeadline.innerHTML = '';
        modalDeadline.appendChild(iconLabel('clock', expired ? `마감됨 (${deadlineStr})` : `마감 ${deadlineStr}`));
        modalDeadline.classList.toggle('event-timer-expired', expired);
    }

    const isManager = loggedInUser && (loggedInUser.role === 'admin' || firebaseAuth.currentUser?.uid === ev.authorId);
    if (modalDeleteBtn) modalDeleteBtn.style.display = isManager ? 'block' : 'none';

    if (fileListContainer) fileListContainer.innerHTML = '';
    if (fileBox) fileBox.style.display = 'none';
    if (modalText) modalText.innerText = '';
    const previewBox = document.getElementById('event-modal-image-previews');
    renderAttachmentPreviews(previewBox, [], null);

    // 본문 문서를 서버에서 가져온다. 마감 후 비관리자/비작성자는 규칙이 막아 실패한다.
    let contentBlocked = false;
    try {
        const contentSnap = await getDoc(doc(db, 'events', ev.docId, 'content', 'main'));
        if (contentSnap.exists()) {
            const data = contentSnap.data();
            if (modalText) modalText.innerHTML = linkifyText(data.content || '');
            const filesToRender = data.files || [];
            if (openEventId === ev.docId) {
                const parent = ['events', ev.docId];
                renderAttachmentPreviews(previewBox, filesToRender, parent);
                if (filesToRender.length > 0 && fileListContainer) {
                    if (fileBox) fileBox.style.display = 'block';
                    renderAttachmentList(fileListContainer, filesToRender, parent);
                }
            }
        } else {
            contentBlocked = true;
        }
    } catch (err) {
        contentBlocked = true;
    }

    if (contentBlocked && modalText) {
        modalText.innerText = '⛔ 마감되어 내용을 확인할 수 없습니다.';
    }

    // 좋아요 위젯
    if (eventLikeUnsub) { eventLikeUnsub(); eventLikeUnsub = null; }
    eventLikeUnsub = renderLikeWidget(document.getElementById('event-like-mount'), ['events', ev.docId]);

    // 댓글
    const commentWriteContainer = document.getElementById('event-comment-write-container');
    const commentGuestMessage = document.getElementById('event-comment-guest-message');
    const commentsAllowed = !!loggedInUser && !contentBlocked;
    if (commentWriteContainer) commentWriteContainer.style.display = commentsAllowed ? 'block' : 'none';
    if (commentGuestMessage) commentGuestMessage.style.display = commentsAllowed ? 'none' : 'block';

    if (eventCommentsListener) eventCommentsListener();
    eventCommentsListener = onSnapshot(
        query(collection(doc(db, 'events', ev.docId), 'comments'), orderBy('timestamp', 'asc')),
        (snapshot) => {
            const cList = document.getElementById('event-comment-list');
            if (!cList) return;
            cList.innerHTML = '';
            if (snapshot.empty) {
                const emptyState = document.createElement('div');
                emptyState.style.color = 'var(--text-secondary)';
                emptyState.style.textAlign = 'center';
                emptyState.style.fontStyle = 'italic';
                emptyState.style.fontSize = '0.85rem';
                emptyState.style.padding = '1rem 0';
                emptyState.textContent = '등록된 댓글이 없습니다.';
                cList.appendChild(emptyState);
                return;
            }
            snapshot.forEach((docSnap) => {
                const c = docSnap.data();
                const item = document.createElement('div');
                item.className = 'comment-item';

                const header = document.createElement('div');
                header.className = 'comment-header';

                const authorSpan = document.createElement('span');
                authorSpan.style.color = '#fff';
                authorSpan.style.fontWeight = '700';
                authorSpan.textContent = formatAuthorLabel(c);

                const dateSpan = document.createElement('span');
                dateSpan.textContent = c.date || '';

                header.appendChild(authorSpan);
                header.appendChild(dateSpan);

                const body = document.createElement('div');
                body.className = 'comment-body';
                body.textContent = c.content || '';

                item.appendChild(header);
                item.appendChild(body);
                cList.appendChild(item);
            });
        }
    );

    const eventModal = document.getElementById('event-modal');
    if (eventModal) eventModal.style.display = 'flex';
}

export async function addEventComment() {
    if (!loggedInUser) return alert('로그인이 풀렸습니다.');
    const input = document.getElementById('event-comment-input');
    const commentVal = input?.value.trim();
    if (!commentVal) return;

    const uid = firebaseAuth.currentUser?.uid;
    const isAdmin = loggedInUser.role === 'admin';
    let trafficState = null;
    if (!isAdmin) {
        const bytes = getByteLength(commentVal);
        if (bytes > 500) {
            alert(`❌ [바이트 초과] 댓글 크기가 500바이트를 초과하여 등록할 수 없습니다. (현재: ${bytes}바이트)`);
            return;
        }
        trafficState = await readTrafficState(uid);
        if (!trafficState.ok) {
            alert('⚠️ 작성 가능 여부를 확인하는 중 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.\n(' + (trafficState.message || '') + ')');
            return;
        }
        if (!withinLimit(trafficState, 'commentCount', 1, 10)) {
            alert('❌ [작성 빈도 제한] 하루 최대 댓글 작성 가능 횟수(10회)를 초과하여 차단되었습니다.');
            return;
        }
    }

    const date = new Date().toLocaleDateString('ko-KR').replace(/\. /g, '.').replace(/\.$/, '');
    try {
        const batch = writeBatch(db);
        batch.set(doc(collection(doc(db, 'events', currentEventDocId), 'comments')), {
            content: commentVal,
            authorName: loggedInUser.name,
            authorBatch: loggedInUser.batch,
            authorRole: loggedInUser.role,
            authorId: uid,
            date,
            timestamp: Date.now()
        });
        if (!isAdmin) stageQuota(batch, uid, trafficState, { commentCount: 1 });
        await batch.commit();
        if (input) input.value = '';
        alert('댓글이 성공적으로 등록되었습니다.');
    } catch (err) {
        alert('댓글 등록에 실패했습니다: ' + err.message);
    }
}

export async function deleteCurrentEvent() {
    if (!loggedInUser) return;
    if (!confirm('정말 이 이벤트를 삭제 처리 하시겠습니까? 복구가 불가합니다.')) return;
    if (!currentEventDocId) return;
    try {
        // 분할 조각 → 본문 → 카드 순서로 지운다(attachments.js 참고).
        const deletedId = currentEventDocId;
        await deletePostTree('events', deletedId);
        eventOverlay.remove(deletedId);
        refreshEventsLocally();
        alert('성공적으로 이벤트가 영구 제거되었습니다.');
        closeEvent();
    } catch (err) {
        alert('이벤트 삭제에 실패했습니다: ' + err.message);
    }
}

// 모달만 닫는다(주소는 그대로). 뒤로 가기처럼 주소가 먼저 바뀐 경우에 쓴다.
function closeEventModal() {
    const eventModal = document.getElementById('event-modal');
    if (eventModal) eventModal.style.display = 'none';
    if (eventCommentsListener) eventCommentsListener();
    if (eventLikeUnsub) { eventLikeUnsub(); eventLikeUnsub = null; }
    renderAttachmentPreviews(document.getElementById('event-modal-image-previews'), [], null);
    openEventId = null;
}

// 닫기 버튼·삭제 후: 모달을 닫고 주소도 목록(/event)으로 되돌린다.
export function closeEvent() {
    closeEventModal();
    leaveDetailUrl('event');
}

// /event/<docId> 주소와 상세 모달을 연결한다(detailroute.js 참고).
const eventRoute = bindDetailRoute({
    section: 'event',
    findById: (id) => events.find((ev) => ev.docId === id),
    open: (ev) => openEventDetail(ev),
    closeQuietly: closeEventModal,
    openId: () => openEventId,
});

// 현재 메모리에 올라와 있는 이벤트 목록(읽기 전용 사본).
export function getEvents() {
    return events.slice();
}

// [DDoS 대응] notice.js와 같은 이유로 onSnapshot 직결 대신 캐시 폴링으로 바꿨다.
// 자세한 배경은 listCache.js 참고.
export function listenEvents() {
    if (!timerInterval) {
        timerInterval = setInterval(updateTimerCells, 1000);
    }
    pollCachedList('/api/list-events', (data) => {
        events = eventOverlay.apply(data, { fromServer: true });
        renderEvents();
        emit(EVENTS.EVENTS_CHANGED, events);
        eventRoute.dataLoaded();
    }, (err) => reportListLoadError('이벤트', err));
}
