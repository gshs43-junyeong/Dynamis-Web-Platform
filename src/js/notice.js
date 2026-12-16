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
    updateDoc,
    deleteDoc,
    orderBy,
    writeBatch
} from "firebase/firestore";
import { ITEMS_PER_PAGE, formatAuthorLabel, getByteLength, NOTICE_TAGS, linkifyText, uiIcon, iconLabel } from './utils.js';
import { prepareAttachments, uploadAttachments, countChunks, deletePostTree, renderAttachmentList, renderAttachmentPreviews, deleteAttachmentChunks } from './attachments.js';
import { pushDetailUrl, leaveDetailUrl, bindDetailRoute } from './detailroute.js';
import { reportListLoadError } from './loaderror.js';
import { pollCachedList, createListOverlay } from './listCache.js';
import { loggedInUser, ensureAdminAction } from './state.js';
import { renderLikeWidget } from './likes.js';
import { emit, EVENTS } from './bus.js';
import { isUnread, createNewBadge } from './unread.js';

let notices = [];
let displayNoticesGlobal = [];
let currentNoticeDocId = null;
// 지금 상세 모달에 열려 있는 글(닫혀 있으면 null). currentNoticeDocId는 닫은 뒤에도
// 남아 있어서 "열려 있는지" 판단에 쓸 수 없다.
let openNoticeId = null;
let commentsSnapshotListener = null;
let noticeLikeUnsub = null;
let currentPage = 1;
let activeTagFilter = null;
// 내가 방금 쓴·지운·고정한 공지를 캐시 목록보다 먼저 화면에 반영한다(listCache.js).
const noticeOverlay = createListOverlay();

function refreshNoticesLocally() {
    notices = noticeOverlay.apply(notices);
    renderNotices();
    emit(EVENTS.NOTICES_CHANGED, notices);
}

// 태그 텍스트(한글)를 CSS 클래스에 쓸 수 있는 슬러그로 매핑.
const TAG_SLUG_MAP = {
    '학술 자료': 'academic',
    '이벤트 안내': 'event',
    '설문 조사': 'survey',
    '활동 기록': 'activity',
    '기타': 'etc'
};
function tagSlug(tag) {
    return TAG_SLUG_MAP[tag] || 'etc';
}

export async function addNotice() {
    const titleInput = document.getElementById('post-title');
    const contentInput = document.getElementById('post-content');
    const fileInput = document.getElementById('post-file');
    const tagSelect = document.getElementById('post-tag');

    const title = titleInput?.value.trim();
    const content = contentInput?.value.trim();
    const tag = tagSelect?.value || '';
    if (!title || !content) return alert('제목과 내용을 빠짐없이 기입해 주세요.');
    if (!NOTICE_TAGS.includes(tag)) return alert('공지 태그를 선택해 주세요.');
    if (!loggedInUser) return alert('인증 세션이 만료되었습니다.');

    const uid = firebaseAuth.currentUser?.uid;
    const isAdmin = loggedInUser.role === 'admin';

    // 관리자는 기존대로 한도에서 제외된다(규칙도 동일하게 예외 처리).
    let trafficState = null;
    if (!isAdmin) {
        const contentBytes = getByteLength(content);
        if (contentBytes > 2000) {
            alert(`❌ [바이트 초과] 공지사항 본문 크기가 2000바이트를 초과하여 게시할 수 없습니다. (현재: ${contentBytes}바이트)`);
            return;
        }

        trafficState = await readTrafficState(uid);
        if (!trafficState.ok) {
            alert('⚠️ 작성 가능 여부를 확인하는 중 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.\n(' + (trafficState.message || '') + ')');
            return;
        }
        if (!withinLimit(trafficState, 'noticeCount', 1, 5)) {
            alert('❌ [작성 빈도 제한] 악성 트래픽 및 오뷰즈 방어 정책에 의해 하루 최대 공지사항 작성 한도(5회)를 초과하여 차단되었습니다.');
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
    // 목록 카드(항상 읽기 가능, 가볍다) — 본문·첨부는 별도 문서에 넣어 목록을
    // 보기만 하는 방문자가 그 바이트를 매번 내려받지 않게 한다. hasFiles는 목록의
    // 첨부 아이콘 표시용 불리언 하나만 남겨 둔 것이라 비용에 영향이 없다.
    const noticeCard = {
        title,
        tag,
        authorName: loggedInUser.name,
        authorBatch: loggedInUser.batch,
        authorRole: loggedInUser.role,
        authorId: uid,
        date,
        pinned: false,
        hasFiles: attachmentItems.length > 0,
        timestamp: Date.now()
    };

    const submitBtn = document.querySelector('[data-action="notice-add"]');
    const submitLabel = submitBtn?.textContent;
    const totalChunks = countChunks(attachmentItems);
    if (submitBtn) submitBtn.disabled = true;
    const noticeRef = doc(collection(db, 'notices'));
    let cardCommitted = false;
    let chunksWritten = false;
    try {
        // 1) 관리자 대용량 첨부의 분할 조각을 먼저 올린다. 실패하면 uploadAttachments가
        //    올린 조각을 지우므로, 목록에는 첨부가 반쯤 올라간 글이 나타나지 않는다.
        if (totalChunks > 0 && submitBtn) submitBtn.textContent = `첨부 업로드 중... (0/${totalChunks})`;
        const fileEntries = await uploadAttachments(['notices', noticeRef.id], attachmentItems, (done, total) => {
            if (submitBtn) submitBtn.textContent = `첨부 업로드 중... (${done}/${total})`;
        });
        chunksWritten = totalChunks > 0;
        if (submitBtn) submitBtn.textContent = '게시하는 중...';

        // 2) 카드와 카운터는 한 배치로 원자적으로 쓴다(규칙이 getAfter로 대조).
        // 3) 본문은 카드가 커밋된 뒤에 써야 한다 — 본문 규칙이 카드 문서를 get()으로
        //    읽어 작성자를 확인하므로 같은 배치에 넣으면 아직 없는 것으로 보인다.
        const batch = writeBatch(db);
        batch.set(noticeRef, noticeCard);
        if (!isAdmin) {
            const deltas = { noticeCount: 1 };
            if (totalNewSize > 0) deltas.uploadBytes = totalNewSize;
            stageQuota(batch, uid, trafficState, deltas);
        }
        await batch.commit();
        cardCommitted = true;

        await setDoc(doc(db, 'notices', noticeRef.id, 'content', 'main'), {
            content,
            files: fileEntries
        });
        if (titleInput) titleInput.value = '';
        if (contentInput) contentInput.value = '';
        if (fileInput) fileInput.value = '';
        if (tagSelect) tagSelect.value = '';
        noticeOverlay.upsert({ ...noticeCard, docId: noticeRef.id });
        currentPage = 1;
        refreshNoticesLocally();
        alert('공지사항이 성공적으로 등록되었습니다.');
    } catch (err) {
        // 본문까지 쓰지 못했으면 반쯤 만들어진 글(빈 카드·남은 조각)을 치운다.
        if (cardCommitted) {
            await deletePostTree('notices', noticeRef.id).catch(() => {});
        } else if (chunksWritten) {
            await deleteAttachmentChunks(['notices', noticeRef.id]).catch(() => {});
        }
        alert('작성 실패 (파일 용량이 너무 크거나 서버 통신 오류입니다): ' + err.message);
    } finally {
        if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.textContent = submitLabel;
        }
    }
}

export async function togglePin(docId, isChecked) {
    if (!ensureAdminAction()) return;
    await updateDoc(doc(db, 'notices', docId), { pinned: isChecked });
    const current = notices.find((n) => n.docId === docId);
    if (current) {
        noticeOverlay.upsert({ ...current, pinned: isChecked });
        refreshNoticesLocally();
    }
}

export function renderNotices() {
    const list = document.getElementById('notice-list');
    if (!list) return;

    const isAdmin = loggedInUser && loggedInUser.role === 'admin';
    const pinHeader = document.getElementById('th-pin-header');
    if (pinHeader) pinHeader.style.display = isAdmin ? 'table-cell' : 'none';

    const filteredNotices = activeTagFilter
        ? notices.filter((n) => n.tag === activeTagFilter)
        : notices;

    displayNoticesGlobal = [...filteredNotices].sort((a, b) => {
        if (a.pinned && !b.pinned) return -1;
        if (!a.pinned && b.pinned) return 1;
        return (b.timestamp || 0) - (a.timestamp || 0);
    });
    updateTagFilterButtonsUI();
    renderNoticePage(currentPage);
}

// 공지 목록 상단 태그 필터 버튼 클릭 시 호출. 빈 문자열(또는 falsy 값)은 "전체"를 뜻한다.
export function changeNoticeTagFilter(tag) {
    activeTagFilter = tag || null;
    currentPage = 1;
    renderNotices();
}

function updateTagFilterButtonsUI() {
    document.querySelectorAll('.notice-tag-filter-btn').forEach((btn) => {
        const btnTag = btn.dataset.tag || '';
        btn.classList.toggle('active', btnTag === (activeTagFilter || ''));
    });
}

function renderNoticePage(pageNum) {
    const list = document.getElementById('notice-list');
    if (!list) return;
    list.innerHTML = '';
    const isAdmin = loggedInUser && loggedInUser.role === 'admin';

    const startIdx = (pageNum - 1) * ITEMS_PER_PAGE;
    const endIdx = startIdx + ITEMS_PER_PAGE;
    const slicedNotices = displayNoticesGlobal.slice(startIdx, endIdx);

    slicedNotices.forEach((n, index) => {
        const tr = document.createElement('tr');
        if (n.pinned) tr.style.backgroundColor = 'rgba(255, 255, 255, 0.04)';

        if (isAdmin) {
            const pinTd = document.createElement('td');
            pinTd.className = 'pin-col';
            const pinInput = document.createElement('input');
            pinInput.type = 'checkbox';
            pinInput.className = 'pin-checkbox';
            pinInput.checked = !!n.pinned;
            pinInput.addEventListener('change', () => togglePin(n.docId, pinInput.checked));
            pinTd.appendChild(pinInput);
            tr.appendChild(pinTd);
        }

        const titleTd = document.createElement('td');
        titleTd.className = 'clickable-td';
        if (n.tag) {
            const tagBadge = document.createElement('span');
            tagBadge.className = `notice-tag-badge notice-tag-${tagSlug(n.tag)}`;
            tagBadge.textContent = n.tag;
            titleTd.appendChild(tagBadge);
        }
        if (n.pinned) titleTd.appendChild(uiIcon('pin', { className: 'icon-lead' }));
        const titleTextSpan = document.createElement('span');
        titleTextSpan.textContent = `${n.pinned ? '[고정] ' : ''}${n.title || ''}`;
        titleTd.appendChild(titleTextSpan);
        // hasFiles는 새 형태(카드+본문 분리) 공지의 첨부 표시용, n.files는 아직
        // 이관되지 않은 옛 형태(카드에 본문·첨부가 그대로 있는) 공지를 위한 대비다.
        if (n.hasFiles || (n.files && n.files.length)) {
            titleTd.appendChild(uiIcon('paperclip', { muted: true, className: 'icon-trail' }));
        }
        if (isUnread('notice', n.timestamp)) titleTd.appendChild(createNewBadge());
        titleTd.addEventListener('click', () => viewNotice(startIdx + index));
        tr.appendChild(titleTd);

        const authorTd = document.createElement('td');
        authorTd.style.color = 'var(--text-secondary)';
        authorTd.style.fontSize = '0.95rem';
        authorTd.textContent = formatAuthorLabel(n);
        tr.appendChild(authorTd);

        const dateTd = document.createElement('td');
        dateTd.style.color = 'var(--text-secondary)';
        dateTd.style.fontSize = '0.95rem';
        dateTd.textContent = n.date || '';
        tr.appendChild(dateTd);

        list.appendChild(tr);
    });
    renderPaginationControls();
}

function renderPaginationControls() {
    const container = document.getElementById('pagination-controls');
    if (!container) return;
    container.innerHTML = '';

    const totalPages = Math.ceil(displayNoticesGlobal.length / ITEMS_PER_PAGE);
    if (totalPages <= 1) return;

    const PAGE_BLOCK_SIZE = 10;
    const currentBlock = Math.ceil(currentPage / PAGE_BLOCK_SIZE);
    const startPage = (currentBlock - 1) * PAGE_BLOCK_SIZE + 1;
    const endPage = Math.min(startPage + PAGE_BLOCK_SIZE - 1, totalPages);

    if (startPage > 1) {
        const prevBtn = document.createElement('button');
        prevBtn.innerText = '이전';
        prevBtn.type = 'button';
        prevBtn.className = 'page-btn';
        prevBtn.onclick = () => changePage(startPage - 1);
        container.appendChild(prevBtn);
    }

    for (let i = startPage; i <= endPage; i++) {
        const btn = document.createElement('button');
        btn.innerText = `${i}`;
        btn.type = 'button';
        btn.className = `page-btn ${i === currentPage ? 'active' : ''}`;
        btn.onclick = () => changePage(i);
        container.appendChild(btn);
    }

    if (endPage < totalPages) {
        const nextBtn = document.createElement('button');
        nextBtn.innerText = '다음';
        nextBtn.type = 'button';
        nextBtn.className = 'page-btn';
        nextBtn.onclick = () => changePage(endPage + 1);
        container.appendChild(nextBtn);
    }
}

export function changePage(pageNum) {
    currentPage = pageNum;
    renderNoticePage(currentPage);
}

export function viewNotice(index) {
    openNoticeDetail(displayNoticesGlobal[index]);
}

// docId로 바로 상세를 연다. 홈 대시보드·통합 검색처럼 목록 인덱스를 모르는
// 곳에서 쓰기 위한 진입점 (태그 필터에 걸려 목록에 없는 글도 열 수 있다).
export function openNoticeById(docId) {
    openNoticeDetail(notices.find((n) => n.docId === docId));
}

async function openNoticeDetail(n) {
    if (!n) return;
    currentNoticeDocId = n.docId;
    openNoticeId = n.docId;
    pushDetailUrl('notice', n.docId);

    const modalTitle = document.getElementById('modal-title');
    const modalTag = document.getElementById('modal-tag');
    const modalAuthor = document.getElementById('modal-author');
    const modalDate = document.getElementById('modal-date');
    const modalText = document.getElementById('modal-text');
    const modalDeleteBtn = document.getElementById('modal-delete-btn');
    const fileBox = document.getElementById('modal-file-box');
    const fileListContainer = document.getElementById('modal-file-list');

    if (modalTitle) modalTitle.innerText = n.title;
    if (modalTag) {
        if (n.tag) {
            modalTag.textContent = n.tag;
            modalTag.className = `notice-tag-badge notice-tag-${tagSlug(n.tag)}`;
            modalTag.style.display = 'inline-block';
        } else {
            modalTag.style.display = 'none';
        }
    }
    if (modalAuthor) {
        modalAuthor.innerHTML = '';
        modalAuthor.appendChild(iconLabel('author', formatAuthorLabel(n)));
    }
    if (modalDate) {
        modalDate.innerHTML = '';
        modalDate.appendChild(iconLabel('calendar', n.date || '', { muted: true }));
    }
    if (modalDeleteBtn) modalDeleteBtn.style.display = (loggedInUser && loggedInUser.role === 'admin') ? 'block' : 'none';

    if (noticeLikeUnsub) { noticeLikeUnsub(); noticeLikeUnsub = null; }
    noticeLikeUnsub = renderLikeWidget(document.getElementById('notice-like-mount'), ['notices', n.docId]);

    if (fileListContainer) fileListContainer.innerHTML = '';
    if (fileBox) fileBox.style.display = 'none';
    const previewBox = document.getElementById('modal-image-previews');
    renderAttachmentPreviews(previewBox, [], null);

    // 옛 형태(카드에 본문·첨부가 그대로 있는) 공지는 바로 보여주고, 새 형태는
    // notices/{id}/content/main에서 따로 읽어온다 — 목록을 볼 때는 이 바이트를
    // 아예 내려받지 않다가, 글을 열 때만 딱 그 글의 본문만 받는다.
    let content = n.content;
    let files = n.files || [];
    if (content === undefined) {
        if (modalText) modalText.innerText = '';
        try {
            const contentSnap = await getDoc(doc(db, 'notices', n.docId, 'content', 'main'));
            const data = contentSnap.exists() ? contentSnap.data() : {};
            content = data.content || '';
            files = data.files || [];
        } catch (err) {
            if (modalText) modalText.innerText = '⛔ 본문을 불러오지 못했습니다.';
            content = null;
        }
    }
    if (content !== null && modalText) modalText.innerHTML = linkifyText(content || '');
    // 본문을 기다리는 사이 다른 글로 넘어갔으면 이 글의 이미지를 그리지 않는다.
    if (openNoticeId !== n.docId) return;
    const parent = ['notices', n.docId];
    renderAttachmentPreviews(previewBox, files, parent);

    if (files.length > 0) {
        if (fileBox) fileBox.style.display = 'block';
        renderAttachmentList(fileListContainer, files, parent);
    }

    const commentWriteContainer = document.getElementById('comment-write-container');
    const commentGuestMessage = document.getElementById('comment-guest-message');
    if (commentWriteContainer) commentWriteContainer.style.display = loggedInUser ? 'block' : 'none';
    if (commentGuestMessage) commentGuestMessage.style.display = loggedInUser ? 'none' : 'block';

    if (commentsSnapshotListener) commentsSnapshotListener();
    commentsSnapshotListener = onSnapshot(
        query(collection(doc(db, 'notices', n.docId), 'comments'), orderBy('timestamp', 'asc')),
        (snapshot) => {
            const cList = document.getElementById('comment-list');
            if (!cList) return;
            cList.innerHTML = '';
            if (snapshot.empty) {
                cList.innerHTML = '';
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

    const noticeModal = document.getElementById('notice-modal');
    if (noticeModal) noticeModal.style.display = 'flex';
}

export async function addComment() {
    if (!loggedInUser) return alert('로그인이 풀렸습니다.');
    const input = document.getElementById('comment-input');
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
            alert('❌ [작성 빈도 제한] 악성 트래픽 방어 정책에 의해 하루 최대 댓글 작성 가능 횟수(10회)를 초과하여 차단되었습니다.');
            return;
        }
    }

    const date = new Date().toLocaleDateString('ko-KR').replace(/\. /g, '.').replace(/\.$/, '');
    try {
        const batch = writeBatch(db);
        batch.set(doc(collection(doc(db, 'notices', currentNoticeDocId), 'comments')), {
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

export async function deleteCurrentNotice() {
    if (!ensureAdminAction()) return;
    if (!confirm('정말 이 공지사항을 삭제 처리 하시겠습니까? 복구가 불가합니다.')) return;
    if (!currentNoticeDocId) return;
    try {
        // 분할 조각 → 본문 → 카드 순서로 지운다(attachments.js 참고).
        const deletedId = currentNoticeDocId;
        await deletePostTree('notices', deletedId);
        noticeOverlay.remove(deletedId);
        refreshNoticesLocally();
        alert('성공적으로 공지가 영구 제거되었습니다.');
        closeNotice();
    } catch (err) {
        alert('공지사항 삭제에 실패했습니다: ' + err.message);
    }
}

// 모달만 닫는다(주소는 그대로). 뒤로 가기처럼 주소가 먼저 바뀐 경우에 쓴다.
function closeNoticeModal() {
    const noticeModal = document.getElementById('notice-modal');
    if (noticeModal) noticeModal.style.display = 'none';
    if (commentsSnapshotListener) commentsSnapshotListener();
    if (noticeLikeUnsub) { noticeLikeUnsub(); noticeLikeUnsub = null; }
    renderAttachmentPreviews(document.getElementById('modal-image-previews'), [], null);
    openNoticeId = null;
}

// 닫기 버튼·삭제 후: 모달을 닫고 주소도 목록(/notice)으로 되돌린다.
export function closeNotice() {
    closeNoticeModal();
    leaveDetailUrl('notice');
}

// /notice/<docId> 주소와 상세 모달을 연결한다(detailroute.js 참고).
const noticeRoute = bindDetailRoute({
    section: 'notice',
    findById: (id) => notices.find((n) => n.docId === id),
    open: (n) => openNoticeDetail(n),
    closeQuietly: closeNoticeModal,
    openId: () => openNoticeId,
});

// 현재 메모리에 올라와 있는 공지 목록(읽기 전용 사본).
// 홈 대시보드·통합 검색이 Firestore를 다시 구독하지 않고 이 값을 재사용한다.
export function getNotices() {
    return notices.slice();
}

// [DDoS 대응] 목록은 더 이상 onSnapshot으로 Firestore에 직결하지 않는다.
// /api/list-notices(Redis 캐시, 30초 TTL)를 폴링한다 — 방문자 수와 무관하게
// Firestore 읽기가 TTL당 최대 1건으로 상한이 걸린다. 자세한 배경은
// listCache.js 참고. 개별 공지 본문(content/main)과 댓글은 그대로 실시간
// 구독을 유지한다 — 접근 패턴이 분산적이라 캐싱 이득이 적고, 이미 지연 로딩
// 구조라 비용도 낮다.
export function listenNotices() {
    pollCachedList('/api/list-notices', (data) => {
        notices = noticeOverlay.apply(data, { fromServer: true });
        renderNotices();
        emit(EVENTS.NOTICES_CHANGED, notices);
        noticeRoute.dataLoaded();
    }, (err) => reportListLoadError('공지사항', err));
}
