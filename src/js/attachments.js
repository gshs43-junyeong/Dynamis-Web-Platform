// 공지·이벤트 첨부파일: 준비(검증·인코딩), 업로드, 다운로드, 미리보기, 삭제.
//
// 첨부는 두 가지 형태로 저장된다.
//
// 1) 인라인 — { fileName, fileSize, fileData: 'data:...;base64,...' }
//    본문 문서(<글>/content/main) 안에 그대로 들어간다. 모든 등급이 쓰는 기본
//    형태이고, 파일당 500KB·합계 약 900KB까지만 담긴다(Firestore 문서 1MiB 상한).
//
// 2) 분할 저장 — { fileName, fileSize, mime, chunkCount, fileId }
//    관리자 전용(v1.0.1). 요금제를 Blaze로 바꾸지 않으면 Firebase Storage를 쓸 수
//    없어서, 파일 원본 바이트를 약 900KB 조각으로 잘라 <글>/chunks/{fileId}_{i}
//    문서들에 나눠 담는다. 파일당 10MB, 글 1건당 합계 20MB까지 허용한다.
//    조각은 글을 열 때가 아니라 "다운로드하거나 이미지 보기를 누를 때"만 읽는다 —
//    Spark 요금제의 월 전송량(10GiB)을 아끼기 위해서다.
//
// 서버 규칙(firebase.rules)의 fileEntryOk()/chunkedFileOk()와 /chunks 규칙이 같은
// 상한을 강제한다. 여기 값을 바꾸면 규칙도 함께 고칠 것.
import { db } from './firebase-config.js';
import { Bytes, collection, deleteDoc, doc, getDoc, getDocs, setDoc } from 'firebase/firestore';
import { withinLimit } from './traffic.js';
import {
    isSafeAttachmentData,
    isPreviewableImage,
    hasAllowedAttachmentName,
    normalizeAttachmentMime,
    PREVIEWABLE_IMAGE_MIME,
    ALLOWED_ATTACHMENT_EXTENSION_LABEL,
    MAX_ATTACHMENT_FILE_BYTES,
    MAX_ATTACHMENT_TOTAL_ENCODED_BYTES,
    uiIcon,
} from './utils.js';

export const CHUNK_BYTES = 900 * 1024;
export const ADMIN_MAX_FILE_BYTES = 10 * 1024 * 1024;
export const ADMIN_MAX_TOTAL_BYTES = 20 * 1024 * 1024;
export const MAX_CHUNKS_PER_FILE = Math.ceil(ADMIN_MAX_FILE_BYTES / CHUNK_BYTES); // 12
const MAX_FILES_PER_POST = 10;
const MEMBER_DAILY_UPLOAD_BYTES = 2 * 1024 * 1024;
const FILE_ID_PATTERN = /^[A-Za-z0-9]{1,32}$/;
const PREVIEWABLE_IMAGE_EXT = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif'];

export function formatFileSize(bytes) {
    const n = Number(bytes) || 0;
    if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)}MB`;
    if (n >= 1024) return `${Math.round(n / 1024)}KB`;
    return `${n}B`;
}

function readAsDataURL(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = (e) => resolve(e.target.result);
        reader.onerror = () => reject(reader.error || new Error('파일을 읽지 못했습니다.'));
        reader.readAsDataURL(file);
    });
}

function randomFileId() {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    const bytes = crypto.getRandomValues(new Uint8Array(20));
    return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

/** 분할 저장 첨부 항목으로서 형식이 올바른지(서버 규칙과 같은 기준). */
export function isChunkedEntry(f) {
    return !!f
        && typeof f.fileData === 'undefined'
        && typeof f.fileId === 'string' && FILE_ID_PATTERN.test(f.fileId)
        && Number.isInteger(f.chunkCount) && f.chunkCount >= 1 && f.chunkCount <= MAX_CHUNKS_PER_FILE
        && Number.isInteger(f.fileSize) && f.fileSize > 0 && f.fileSize <= ADMIN_MAX_FILE_BYTES
        && hasAllowedAttachmentName(f.fileName);
}

function isPreviewableChunked(f) {
    if (!isChunkedEntry(f)) return false;
    const ext = f.fileName.slice(f.fileName.lastIndexOf('.') + 1).toLowerCase();
    return PREVIEWABLE_IMAGE_EXT.includes(ext) && PREVIEWABLE_IMAGE_MIME.includes(String(f.mime || '').toLowerCase());
}

/**
 * 선택한 파일들을 검증하고, 업로드할 항목 목록을 만든다.
 * 반환: { ok:true, items, totalNewSize } 또는 { ok:false, message }
 *   items[i] = { kind:'inline', entry } | { kind:'chunked', file }
 *
 * 관리자: 파일당 10MB·합계 20MB. 작은 파일은 그대로 인라인으로 두고(본문을 열면
 *   바로 미리보기 가능), 인라인 한도를 넘는 파일만 분할 저장한다. 일일 업로드
 *   한도(2MB)는 관리자에게 적용되지 않는다.
 * 그 외: 파일당 500KB·인코딩 후 합계 900KB·하루 2MB(기존과 동일).
 */
export async function prepareAttachments(fileList, { role, trafficState } = {}) {
    const files = Array.from(fileList || []);
    if (files.length === 0) return { ok: true, items: [], totalNewSize: 0 };
    const fail = (message) => ({ ok: false, message });

    if (role === 'honored') return fail('❌ 명예부원 등급은 파일 업로드가 절대 허용되지 않습니다.');
    if (files.length > MAX_FILES_PER_POST) return fail(`❌ 첨부파일은 글 하나에 최대 ${MAX_FILES_PER_POST}개까지 올릴 수 있습니다.`);
    const isAdmin = role === 'admin';

    const totalNewSize = files.reduce((sum, f) => sum + f.size, 0);

    // 파일이 너무 크면 FileReader로 메모리에 올리기 전에 막는다(브라우저 멈춤 방지).
    const perFileLimit = isAdmin ? ADMIN_MAX_FILE_BYTES : MAX_ATTACHMENT_FILE_BYTES;
    const oversized = files.find((f) => f.size > perFileLimit);
    if (oversized) {
        return fail(`❌ [파일 크기 초과] "${oversized.name}" 파일이 첨부 가능한 개별 용량(${formatFileSize(perFileLimit)})을 초과합니다.`);
    }

    // 확장자 화이트리스트. 받는 사람이 파일을 열었을 때 무엇이 실행되는지는 저장된
    // 이름의 확장자가 정한다. 같은 검사가 firebase.rules에도 있다.
    const badName = files.find((f) => !hasAllowedAttachmentName(f.name));
    if (badName) {
        return fail(`❌ [허용되지 않는 형식] "${badName.name}"은(는) 첨부할 수 없습니다.\n허용 확장자: ${ALLOWED_ATTACHMENT_EXTENSION_LABEL}`);
    }

    if (isAdmin) {
        if (totalNewSize > ADMIN_MAX_TOTAL_BYTES) {
            return fail(`❌ [첨부 합계 초과] 글 하나의 첨부 합계는 ${formatFileSize(ADMIN_MAX_TOTAL_BYTES)}까지입니다. (현재: ${formatFileSize(totalNewSize)})`);
        }
    } else if (!withinLimit(trafficState, 'uploadBytes', totalNewSize, MEMBER_DAILY_UPLOAD_BYTES)) {
        return fail('⚠️ [업로드 제한] 하루 최대 파일 업로드 총량(2MB)을 초과하였거나 이번 파일이 허용치를 초과했습니다.');
    }

    const items = [];
    let inlineEncoded = 0;
    for (const file of files) {
        if (file.size <= MAX_ATTACHMENT_FILE_BYTES) {
            const data = await readAsDataURL(file);
            if (inlineEncoded + data.length <= MAX_ATTACHMENT_TOTAL_ENCODED_BYTES) {
                items.push({ kind: 'inline', entry: { fileName: file.name, fileSize: file.size, fileData: data } });
                inlineEncoded += data.length;
                continue;
            }
            if (!isAdmin) {
                return fail('❌ [첨부 합계 초과] 첨부파일들의 합계 용량이 허용치를 초과합니다. 파일 수를 줄이거나 더 작은 파일로 시도해 주세요.');
            }
        }
        // 여기까지 오는 것은 관리자뿐이다(그 외 등급은 위에서 걸러진다).
        // 빈 파일은 인라인 한도를 넘을 수 없으므로 분할 항목은 항상 1바이트 이상이다.
        items.push({ kind: 'chunked', file });
    }
    return { ok: true, items, totalNewSize };
}

/** 분할 저장이 필요한 조각 수(진행률 표시용). */
export function countChunks(items) {
    return items.reduce((sum, it) => sum + (it.kind === 'chunked' ? Math.ceil(it.file.size / CHUNK_BYTES) : 0), 0);
}

/**
 * items를 업로드하고, content/main의 files 배열에 넣을 항목들을 돌려준다.
 * parent: ['notices', id] 처럼 글 문서 경로 조각.
 * 조각 업로드 중 실패하면 이미 올린 조각을 지우고 예외를 다시 던진다.
 */
export async function uploadAttachments(parent, items, onProgress) {
    const entries = [];
    const written = [];
    const total = countChunks(items);
    let done = 0;
    try {
        for (const it of items) {
            if (it.kind === 'inline') {
                entries.push(it.entry);
                continue;
            }
            const file = it.file;
            const fileId = randomFileId();
            const chunkCount = Math.ceil(file.size / CHUNK_BYTES);
            for (let i = 0; i < chunkCount; i++) {
                const buf = new Uint8Array(await file.slice(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES).arrayBuffer());
                const ref = doc(db, ...parent, 'chunks', `${fileId}_${i}`);
                await setDoc(ref, { data: Bytes.fromUint8Array(buf) });
                written.push(ref);
                done += 1;
                onProgress?.(done, total);
            }
            entries.push({
                fileName: file.name,
                fileSize: file.size,
                mime: normalizeAttachmentMime(file.type),
                chunkCount,
                fileId,
            });
        }
    } catch (err) {
        await Promise.all(written.map((ref) => deleteDoc(ref).catch(() => {})));
        throw err;
    }
    return entries;
}

/** 글에 딸린 분할 조각을 전부 지운다(글 삭제 시). 조각이 없으면 아무 일도 없다. */
export async function deleteAttachmentChunks(parent) {
    const snap = await getDocs(collection(db, ...parent, 'chunks'));
    await Promise.all(snap.docs.map((d) => deleteDoc(d.ref)));
}

/**
 * 글 하나를 통째로 지운다: 분할 조각 → 본문(content/main) → 카드 순서.
 * 조각·본문 규칙이 카드 문서를 읽어 작성자를 확인하므로 카드는 마지막에 지운다.
 * 옛 형태 글은 조각·본문 문서가 없으므로 그 단계의 실패는 넘긴다.
 */
export async function deletePostTree(collectionName, id) {
    await deleteAttachmentChunks([collectionName, id]).catch((err) => {
        console.warn(`[Attachments] ${collectionName}/${id} 조각 정리 실패(계속 진행):`, err.message);
    });
    await deleteDoc(doc(db, collectionName, id, 'content', 'main')).catch(() => {});
    await deleteDoc(doc(db, collectionName, id));
}

/** 분할 조각을 모아 Blob으로 만든다. 조각이 빠져 있으면 예외. */
export async function fetchAttachmentBlob(parent, entry, type) {
    const snaps = await Promise.all(
        Array.from({ length: entry.chunkCount }, (_, i) => getDoc(doc(db, ...parent, 'chunks', `${entry.fileId}_${i}`)))
    );
    const parts = snaps.map((s) => {
        const data = s.exists() ? s.data().data : null;
        if (!(data instanceof Bytes)) throw new Error('첨부파일 조각이 일부 누락되었습니다.');
        return data.toUint8Array();
    });
    const blob = new Blob(parts, { type });
    if (blob.size !== entry.fileSize) throw new Error('첨부파일 크기가 기록과 다릅니다.');
    return blob;
}

function clickDownload(href, fileName) {
    const a = document.createElement('a');
    a.href = href;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
}

const BLOCKED_MESSAGE = '⛔ 첨부파일 형식이 올바르지 않아 다운로드를 차단했습니다. 관리자에게 신고해 주세요.';

/**
 * 첨부 하나를 내려받는다. 로그인은 필요 없다(v1.0.1부터 열람·다운로드는 누구나).
 * 인라인: 형식(MIME)과 저장될 이름(확장자)을 둘 다 검사한 뒤 data: URL로 저장.
 * 분할: 조각을 모아 octet-stream Blob으로 저장(브라우저가 열지 않고 저장만 한다).
 */
export async function downloadAttachment(parent, fObj, labelEl) {
    if (typeof fObj?.fileData === 'string') {
        if (!isSafeAttachmentData(fObj.fileData) || !hasAllowedAttachmentName(fObj.fileName)) {
            alert(BLOCKED_MESSAGE);
            return;
        }
        clickDownload(fObj.fileData, fObj.fileName);
        return;
    }
    if (!isChunkedEntry(fObj)) {
        alert(BLOCKED_MESSAGE);
        return;
    }
    if (labelEl?.dataset.loading === '1') return;
    const original = labelEl?.textContent;
    if (labelEl) {
        labelEl.dataset.loading = '1';
        labelEl.textContent = `${fObj.fileName} 불러오는 중... (${formatFileSize(fObj.fileSize)})`;
    }
    try {
        const blob = await fetchAttachmentBlob(parent, fObj, 'application/octet-stream');
        const url = URL.createObjectURL(blob);
        clickDownload(url, fObj.fileName);
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (err) {
        alert('첨부파일을 불러오지 못했습니다: ' + (err?.message || err));
    } finally {
        if (labelEl) {
            delete labelEl.dataset.loading;
            labelEl.textContent = original;
        }
    }
}

/** 첨부 다운로드 링크 목록을 그린다. */
export function renderAttachmentList(container, files, parent) {
    if (!container) return;
    container.innerHTML = '';
    (files || []).forEach((fObj) => {
        const link = document.createElement('a');
        link.className = 'file-item-link';
        link.href = '#';
        link.appendChild(uiIcon('file'));
        const label = document.createElement('span');
        const size = Number.isFinite(fObj?.fileSize) ? ` (${formatFileSize(fObj.fileSize)})` : '';
        label.textContent = `${fObj?.fileName ?? '첨부파일'} 다운로드${size}`;
        link.appendChild(label);
        link.onclick = (e) => {
            e.preventDefault();
            downloadAttachment(parent, fObj, label);
        };
        container.appendChild(link);
    });
}

// 미리보기 컨테이너별로 만든 blob: URL — 다시 그릴 때 해제한다.
const previewUrls = new WeakMap();

function releasePreviewUrls(container) {
    (previewUrls.get(container) || []).forEach((u) => URL.revokeObjectURL(u));
    previewUrls.set(container, []);
}

function makeFigure(fileName) {
    const figure = document.createElement('figure');
    figure.className = 'attachment-preview';
    const img = document.createElement('img');
    img.alt = fileName;
    img.loading = 'lazy';
    img.decoding = 'async';
    img.title = '클릭하면 크게 보기';
    img.addEventListener('click', () => figure.classList.toggle('is-expanded'));
    const caption = document.createElement('figcaption');
    caption.textContent = fileName;
    figure.appendChild(img);
    figure.appendChild(caption);
    return { figure, img };
}

/**
 * 첨부 중 이미지인 것을 container 안에 미리보기로 그린다. 이미지가 없으면 숨긴다.
 * - 인라인 이미지: 검증을 통과한 data: URL을 그대로 쓴다.
 * - 분할 이미지: 조각이 1개(약 900KB 이하)면 바로 불러오고, 더 크면 "이미지 보기"
 *   버튼을 눌렀을 때만 불러온다(월 전송량 보호).
 * 클릭하면 원본 크기로 펼치고, 다시 누르면 접는다.
 */
export function renderAttachmentPreviews(container, files, parent) {
    if (!container) return;
    releasePreviewUrls(container);
    container.innerHTML = '';
    const token = String(Number(container.dataset.renderToken || 0) + 1);
    container.dataset.renderToken = token;
    let count = 0;

    (files || []).forEach((fObj) => {
        if (isPreviewableImage(fObj)) {
            const { figure, img } = makeFigure(fObj.fileName);
            img.src = fObj.fileData;
            container.appendChild(figure);
            count += 1;
            return;
        }
        if (!isPreviewableChunked(fObj)) return;

        const { figure, img } = makeFigure(fObj.fileName);
        img.hidden = true;
        const loadBtn = document.createElement('button');
        loadBtn.type = 'button';
        loadBtn.className = 'btn attachment-preview-load';
        loadBtn.textContent = `🖼 이미지 보기 (${formatFileSize(fObj.fileSize)})`;
        figure.insertBefore(loadBtn, img);

        const load = async () => {
            loadBtn.disabled = true;
            loadBtn.textContent = '이미지 불러오는 중...';
            try {
                const blob = await fetchAttachmentBlob(parent, fObj, fObj.mime.toLowerCase());
                if (container.dataset.renderToken !== token) return; // 그 사이 다른 글을 열었다
                const url = URL.createObjectURL(blob);
                previewUrls.get(container)?.push(url);
                img.src = url;
                img.hidden = false;
                loadBtn.remove();
            } catch (err) {
                if (container.dataset.renderToken !== token) return;
                loadBtn.disabled = false;
                loadBtn.textContent = `⚠️ 불러오기 실패 — 다시 시도 (${formatFileSize(fObj.fileSize)})`;
                console.warn('[Attachments] 이미지 미리보기 실패:', err?.message || err);
            }
        };
        loadBtn.addEventListener('click', load);
        container.appendChild(figure);
        count += 1;
        if (fObj.chunkCount === 1) load();
    });

    container.style.display = count ? 'flex' : 'none';
}
