// 글 상세(공지·이벤트·FAQ)와 주소창을 연결한다.
//
// 글마다 /notice/<docId>, /event/<docId>, /faq/<docId> 주소를 갖는다.
//   - 글을 열면 그 주소로 바뀐다(공유·북마크·새로고침 가능).
//   - 그 주소로 바로 들어오면 목록이 도착하는 대로 해당 글을 연다.
//   - 닫기(×)나 뒤로 가기로 목록 주소로 돌아온다.
//
// 목록은 /api/list-*를 폴링해서 비동기로 도착하므로, 주소가 먼저 오고 데이터가
// 나중에 오는 경우를 위해 "열어야 할 글"을 기억해 뒀다가 데이터가 오면 연다.
import { on, EVENTS } from './bus.js';
import { BASE_PATH, detailPath, parseDetailPath } from './router.js';

// 우리가 상세를 열며 히스토리에 쌓은 항목인지 표시한다. 이 표시가 있을 때만
// 닫기를 history.back()으로 처리한다 — 외부 링크로 바로 들어온 경우 back()을
// 부르면 사이트 밖으로 나가 버리기 때문이다.
const STATE_KEY = 'dynamisDetail';

/** 상세를 열 때 주소를 그 글로 바꾼다. 이미 그 주소면 아무것도 하지 않는다. */
export function pushDetailUrl(section, docId) {
    const target = detailPath(section, docId);
    if (location.pathname === target) return;
    history.pushState({ [STATE_KEY]: true }, '', target);
}

/** 상세를 닫을 때 목록 주소로 되돌린다. 현재 주소가 이 섹션의 상세일 때만 동작한다. */
export function leaveDetailUrl(section) {
    const current = parseDetailPath();
    if (!current || current.section !== section) return;
    if (history.state && history.state[STATE_KEY]) {
        history.back();
    } else {
        history.replaceState({}, '', `${BASE_PATH}/${section}`);
    }
}

/**
 * 한 섹션(notice/event/faq)의 상세 모달을 주소와 연결한다.
 * @param {object} opts
 * @param {'notice'|'event'|'faq'} opts.section
 * @param {(id: string) => object|undefined} opts.findById 현재 목록에서 글 찾기
 * @param {(item: object) => (boolean|void|Promise<boolean|void>)} opts.open
 *        상세 열기. 열지 못했으면 false를 돌려준다(예: 마감된 이벤트).
 * @param {() => void} opts.closeQuietly 주소는 건드리지 않고 모달만 닫기
 * @param {() => string|null} opts.openId 지금 열려 있는 글의 id (닫혀 있으면 null)
 * @returns {{ dataLoaded: () => void }} 목록이 도착할 때마다 호출할 함수
 */
export function bindDetailRoute({ section, findById, open, closeQuietly, openId }) {
    let pendingId = null;
    let loaded = false;

    async function tryOpen() {
        if (!pendingId || !loaded) return;
        const id = pendingId;
        pendingId = null;
        const item = findById(id);
        if (!item) {
            history.replaceState({}, '', `${BASE_PATH}/${section}`);
            alert('삭제되었거나 존재하지 않는 글입니다.');
            return;
        }
        const opened = await open(item);
        // 열지 못했는데(마감 등) 주소만 남아 있으면 새로고침할 때마다 같은 경고가 뜬다.
        if (opened === false && parseDetailPath()?.id === id) {
            history.replaceState({}, '', `${BASE_PATH}/${section}`);
        }
    }

    on(EVENTS.DETAIL_ROUTE, ({ section: routeSection, id }) => {
        if (routeSection === section && id) {
            if (openId() === id) return; // 이미 그 글이 열려 있음(로그인 상태 변경 등으로 재라우팅)
            pendingId = id;
            tryOpen();
            return;
        }
        // 다른 주소로 이동(뒤로 가기 포함)했으면 열려 있던 상세를 닫는다.
        pendingId = null;
        if (openId()) closeQuietly();
    });

    return {
        dataLoaded() {
            loaded = true;
            tryOpen();
        },
    };
}
