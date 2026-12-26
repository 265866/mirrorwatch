/** How much of the window's top the page strip and the tabs cover. Pergola keeps it as the page's scroll padding. */
export function stickyHeight() {
    return Number.parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) || 0;
}

/** Scrolls so that `element` sits right under what stays at the top. */
export function scrollUnderSticky(element: Element) {
    window.scrollTo(0, Math.max(0, element.getBoundingClientRect().top + window.scrollY - stickyHeight()));
}
