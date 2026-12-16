import { loggedInUser } from './state.js';
import { emit, EVENTS } from './bus.js';

export const BASE_PATH = (import.meta.env.BASE_URL || '/').replace(/\/$/, '');

function showSection(id, { preserveScroll = false } = {}) {
    document.querySelectorAll('.section').forEach(s => s.classList.remove('active'));
    document.querySelectorAll('nav a').forEach(a => a.classList.remove('active'));
    document.querySelectorAll('.mobile-nav a').forEach(a => a.classList.remove('active'));
    const section = document.getElementById(id);
    if (!section) return;
    section.classList.add('active');
    const navId = {
        home: 'nav-home',
        notice: 'nav-notice',
        event: 'nav-event',
        faq: 'nav-faq',
        members: 'nav-members',
        admin: 'nav-admin',
        login: 'nav-login',
        signup: 'nav-login',
        mypage: 'nav-login'
    }[id];
    const mobileNavId = {
        home: 'mobile-nav-home',
        notice: 'mobile-nav-notice',
        event: 'mobile-nav-event',
        faq: 'mobile-nav-faq',
        members: 'mobile-nav-members',
        // mobile-nav.html의 관리자 항목은 id가 mobile-admin-menu 하나뿐이다
        // (session.js가 표시/숨김에 그 id를 쓴다). 예전에는 이 <a>에 id를 두 개
        // (mobile-admin-menu, mobile-nav-admin) 써 놓았는데, HTML은 같은 요소에
        // id가 중복되면 첫 번째만 유효하게 취급해 두 번째는 조용히 무시된다 —
        // getElementById('mobile-nav-admin')가 항상 null이라 관리자로 /admin에
        // 들어가도 모바일 메뉴에서 활성 표시가 붙지 않았다.
        admin: 'mobile-admin-menu',
        login: 'mobile-nav-login',
        signup: 'mobile-nav-login',
        mypage: 'mobile-nav-login'
    }[id];
    if (navId && document.getElementById(navId)) document.getElementById(navId).classList.add('active');
    if (mobileNavId && document.getElementById(mobileNavId)) document.getElementById(mobileNavId).classList.add('active');
    if (!preserveScroll) window.scrollTo(0, 0);
    emit(EVENTS.ROUTE_CHANGED, id);
}

const ROUTES = {
    '/home': { section: 'home' },
    '/notice': { section: 'notice' },
    '/event': { section: 'event' },
    '/faq': { section: 'faq' },
    '/members': { section: 'members' },
    '/login': { section: 'login', guestOnly: true },
    '/signup': { section: 'signup', guestOnly: true },
    '/mypage': { section: 'mypage', authRequired: true },
    '/admin': { section: 'admin', adminOnly: true },
    '/privacy': { section: 'privacy' },
    '/guidelines': { section: 'guidelines' }
};

// 글마다 고유 주소를 준다: /notice/<docId>, /event/<docId>, /faq/<docId>.
// 목록 섹션은 그대로 보여주고, 해당 모듈이 DETAIL_ROUTE 신호를 받아 상세 모달을 연다.
// 데이터가 아직 안 왔으면 모듈이 기다렸다가 첫 목록이 도착할 때 연다.
const DETAIL_SECTIONS = ['notice', 'event', 'faq'];
// Firestore 자동 ID는 영숫자 20자다. 그 밖의 문자는 애초에 문서 ID일 수 없으므로
// 주소에서 걸러 낸다(이상한 문자열이 그대로 쿼리·DOM으로 흘러가지 않게).
const DOC_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

let lastSection = null;

/** 현재 주소가 가리키는 상세 글. 없으면 null. */
export function parseDetailPath(pathname = location.pathname) {
    let path = pathname;
    if (BASE_PATH && path.startsWith(BASE_PATH)) path = path.slice(BASE_PATH.length);
    const m = /^\/(notice|event|faq)\/([^/]+)\/?$/.exec(path);
    if (!m) return null;
    let id;
    try { id = decodeURIComponent(m[2]); } catch { return null; }
    return DOC_ID_PATTERN.test(id) ? { section: m[1], id } : null;
}

/** 상세 글의 주소. */
export function detailPath(section, docId) {
    return `${BASE_PATH}/${section}/${encodeURIComponent(docId)}`;
}

export function renderRoute({ fromPopstate = false } = {}) {
    let path = location.pathname;
    if (BASE_PATH && path.startsWith(BASE_PATH)) path = path.slice(BASE_PATH.length);
    if (path === '') path = '/';
    if (path === '/') path = '/home';
    if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);

    // /notice/<id> 같은 상세 주소는 목록 섹션으로 보여주고, 상세는 신호로 넘긴다.
    const detail = parseDetailPath(BASE_PATH + path);
    if (detail) path = '/' + detail.section;

    const route = ROUTES[path];
    if (!route) {
        history.replaceState({}, '', '/home');
        return finishRoute('home', null, fromPopstate);
    }
    const targetHome = BASE_PATH + '/home';
    const targetLogin = BASE_PATH + '/login';
    if (route.guestOnly && loggedInUser) {
        history.replaceState({}, '', targetHome);
        return finishRoute('home', null, fromPopstate);
    }
    if (route.authRequired && !loggedInUser) {
        history.replaceState({}, '', targetLogin);
        return finishRoute('login', null, fromPopstate);
    }
    if (route.adminOnly && (!loggedInUser || loggedInUser.role !== 'admin')) {
        history.replaceState({}, '', targetHome);
        return finishRoute('home', null, fromPopstate);
    }
    finishRoute(route.section, detail ? detail.id : null, fromPopstate);
}

function finishRoute(section, detailId, fromPopstate) {
    // 같은 섹션 안에서 상세를 열고 닫는 이동(뒤로 가기 포함)은 스크롤을 유지한다 —
    // 목록을 보다가 글을 닫았는데 맨 위로 튀면 읽던 위치를 잃는다.
    const sameSection = section === lastSection;
    showSection(section, { preserveScroll: sameSection && (fromPopstate || !!detailId) });
    lastSection = section;
    emit(EVENTS.DETAIL_ROUTE, {
        section: DETAIL_SECTIONS.includes(section) ? section : null,
        id: detailId,
    });
}

export function navigateTo(path) {
    const target = BASE_PATH + path;
    if (location.pathname !== target) {
        history.pushState({}, '', target);
    }
    renderRoute();
}

export function handleAuthNavClick() {
    navigateTo(loggedInUser ? '/mypage' : '/login');
}

window.addEventListener('popstate', () => renderRoute({ fromPopstate: true }));

// 모바일 메뉴 토글
export function toggleMobileMenu() {
    const hamburgerMenu = document.getElementById('hamburger-menu');
    const mobileNav = document.getElementById('mobile-nav');
    const isOpen = hamburgerMenu?.classList.toggle('active');
    mobileNav?.classList.toggle('active', isOpen);
    document.body.classList.toggle('menu-open', isOpen);
}

// 모바일 메뉴 닫기
export function closeMobileMenu() {
    const hamburgerMenu = document.getElementById('hamburger-menu');
    const mobileNav = document.getElementById('mobile-nav');

    if (hamburgerMenu) hamburgerMenu.classList.remove('active');
    if (mobileNav) mobileNav.classList.remove('active');
    document.body.classList.remove('menu-open');
}
