// 캐싱된 목록 API를 주기적으로 폴링하는 공용 헬퍼.
//
// 예전에는 notices/events/faqs/memberProfiles 네 컬렉션을 onSnapshot으로 직접
// 구독했다. 방문자 수만큼 Firestore 읽기가 그대로 과금되는 구조라, 계정/토큰
// 하나만 있으면 짧은 시간에 하루 읽기 한도(무료 티어 50,000건)를 소진시킬 수
// 있었다(DDoS 진단 참고).
//
// 이제는 /api/list-*(Vercel 서버리스 함수, Upstash Redis로 캐싱)를 폴링한다.
// 캐시 TTL 안에서는 방문자가 몇 명이든 Firestore에는 한 번만 요청이 가므로,
// 총 origin 요청 수에 실질적인 상한이 생긴다. 대신 실시간성을 최대 TTL만큼
// (기본 30초) 포기한다 — 공지판 성격상 감수할 만한 트레이드오프로 판단했다.
//
// initSystemConfiguration()이 라우트와 무관하게 앱 부팅 시 네 구독을 전부 열기
// 때문에(대시보드/검색/안읽음 배지가 항상 최신 데이터를 필요로 함), 여기서도
// 폴링은 라우트와 무관하게 계속 돈다 — 다만 그 비용은 이제 방문자 수와 무관한
// 상수(캐시 히트)로 바뀌었으므로 문제가 되지 않는다.

const DEFAULT_INTERVAL_MS = 30000;
const REQUEST_TIMEOUT_MS = 15000;

/**
 * url을 주기적으로 GET하고 결과를 onData로 넘긴다.
 * @param {string} url
 * @param {(data: any) => void} onData
 * @param {(err: Error) => void} onError
 * @param {number} intervalMs
 * @returns {() => void} 폴링을 멈추는 함수
 */
/**
 * 내가 방금 쓰거나 지우거나 고친 글을, 캐시된 목록이 따라잡기 전까지 화면에
 * 먼저 반영하는 오버레이.
 *
 * 목록은 서버 캐시(인스턴스별 30초)와 폴링(30초)을 거쳐 도착하므로, 글을 쓴 본인도
 * 길게는 1~2분 동안 자기 글을 못 보는 일이 있었다(Redis 장애 시 낡은 사본 제공까지
 * 겹치면 더 길다). 서버가 보낸 목록에 이 오버레이를 덧씌워 그 공백을 메운다.
 *
 * 서버 목록이 변경을 반영한 것을 확인하고도 GRACE_MS 동안은 오버레이를 유지한다 —
 * 서버리스 인스턴스마다 캐시가 따로라, 다음 폴링이 아직 낡은 인스턴스에 닿으면 글이
 * 잠깐 사라졌다 나타나는 깜빡임이 생기기 때문이다. MAX_MS가 지나면 무조건 버린다.
 */
export function createListOverlay() {
    const GRACE_MS = 2 * 60 * 1000;
    const MAX_MS = 10 * 60 * 1000;
    const upserts = new Map(); // docId -> { item, at }
    const removals = new Map(); // docId -> at

    return {
        /** 새 글 또는 수정된 글(같은 docId면 덮어쓴다). */
        upsert(item) {
            upserts.set(item.docId, { item, at: Date.now() });
            removals.delete(item.docId);
        },
        /** 지운 글. */
        remove(docId) {
            removals.set(docId, Date.now());
            upserts.delete(docId);
        },
        /**
         * 목록에 오버레이를 덧씌운 새 배열을 돌려준다.
         * fromServer: 서버에서 막 받은 목록이면 true — 반영이 확인된 항목을 정리한다.
         */
        apply(list, { fromServer = false } = {}) {
            const now = Date.now();
            const ids = new Set(list.map((x) => x.docId));
            for (const [id, e] of upserts) {
                const age = now - e.at;
                if (age > MAX_MS || (fromServer && ids.has(id) && age > GRACE_MS)) upserts.delete(id);
            }
            for (const [id, at] of removals) {
                const age = now - at;
                if (age > MAX_MS || (fromServer && !ids.has(id) && age > GRACE_MS)) removals.delete(id);
            }
            const out = list
                .filter((x) => !removals.has(x.docId))
                .map((x) => (upserts.has(x.docId) ? upserts.get(x.docId).item : x));
            for (const [id, e] of upserts) if (!ids.has(id)) out.push(e.item);
            return out;
        },
    };
}

export function pollCachedList(url, onData, onError, intervalMs = DEFAULT_INTERVAL_MS) {
    let stopped = false;
    let timer = null;

    async function tick() {
        try {
            // 타임아웃이 없으면 응답이 안 오는 요청 하나가 tick을 영원히 붙잡아
            // finally의 다음 폴링 예약에 도달하지 못한다 — 폴링이 조용히 영구 중단된다.
            // cache:'no-cache' — 응답의 Cache-Control(max-age=30, stale-while-revalidate=90)
            // 때문에 브라우저가 폴링 요청에 최대 2분 묵은 사본을 돌려줄 수 있었다. 폴링은
            // 어차피 30초 간격이라 브라우저 캐시로 아낄 것이 없고, Firestore는 서버 쪽
            // 캐시(L1/L2)가 계속 보호한다.
            const res = await fetch(url, { cache: 'no-cache', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
            if (!res.ok) {
                throw new Error(`HTTP ${res.status}`);
            }
            const data = await res.json();
            if (!stopped) onData(data);
        } catch (err) {
            if (!stopped) onError(err);
        } finally {
            if (!stopped) timer = setTimeout(tick, intervalMs);
        }
    }

    tick();
    return () => {
        stopped = true;
        if (timer) clearTimeout(timer);
    };
}
