// -------------------------
// AutoplayStopper - Main World Script
// -------------------------
// Runs in the page's own JavaScript world (manifest "world": "MAIN") at document_start,
// before any page script. Patching HTMLMediaElement.prototype.play from the isolated
// content-script world has no effect on the page's code, so the patch has to live here.
//
// Instead of unlocking all media after the first click anywhere on the page (which, on
// single-page apps like Instagram, unlocks every video for the rest of the session),
// playback is only allowed for the specific element the user acted on:
//   - the media element was under the pointer when the user clicked, or
//   - the media element appeared in response to the click, under the click point
//     (e.g. opening a post or a story), or
//   - a key was pressed on the element or on a container of it, or
//   - the user already started this element once.
//
// This script cannot read chrome.storage; content.js (isolated world) sends the per-site
// state with a "autoplaystopper:state" event whose detail is "block" or "allow".

(() => {
    "use strict";

    const STATE_EVENT = "autoplaystopper:state";
    const POINTER_HIT_WINDOW_MS = 5000; // clicked on/over the element
    const NEW_ELEMENT_WINDOW_MS = 2000; // element created by the click
    const KEY_WINDOW_MS = 1000;         // key pressed on/inside the element's container

    const proto = HTMLMediaElement.prototype;
    const realPlay = proto.play;
    const realPause = proto.pause;
    if (!realPlay) return;

    // ---- Per-site state, sent by content.js ----
    let state = null; // null (not known yet) | "block" | "allow"
    let resolveState;
    const stateReady = new Promise(r => { resolveState = r; });

    document.addEventListener(STATE_EVENT, (e) => {
        if (e.detail === "block" || e.detail === "allow") {
            state = e.detail;
            resolveState();
        }
    }, true);

    // If the content script never answers (e.g. extension reloaded), fail closed.
    setTimeout(() => {
        if (state === null) {
            state = "block";
            resolveState();
        }
    }, 3000);

    // ---- User intent tracking ----
    const userStarted = new WeakSet(); // elements the user has started at least once
    let lastPointer = null;            // { t, x, y, existing: WeakSet, hit: WeakSet }
    let lastKey = null;                // { t, target }

    function containsPoint(el, x, y) {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    }

    function onPointerDown(e) {
        if (!e.isTrusted) return;
        const x = e.clientX, y = e.clientY;
        const existing = new WeakSet();
        const hit = new WeakSet();
        for (const m of document.querySelectorAll("video, audio")) {
            existing.add(m);
            if (containsPoint(m, x, y)) hit.add(m);
        }
        lastPointer = { t: performance.now(), x, y, existing, hit };
    }

    function onKey(e) {
        if (!e.isTrusted) return;
        // "click" with detail 0 is a keyboard-activated click (Enter/Space on a button)
        if (e.type === "click" && e.detail !== 0) return;
        lastKey = { t: performance.now(), target: e.target };
    }

    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("click", onKey, true);

    function isUserIntended(el) {
        if (userStarted.has(el)) return true;
        const now = performance.now();

        if (lastPointer) {
            const age = now - lastPointer.t;
            if (age < POINTER_HIT_WINDOW_MS && lastPointer.hit.has(el)) return true;
            // A new element under the click point: the click opened it (post, story, thumbnail swap).
            // New elements elsewhere (e.g. the feed rendered after clicking a nav link) don't count.
            if (age < NEW_ELEMENT_WINDOW_MS && el.isConnected && !lastPointer.existing.has(el) &&
                containsPoint(el, lastPointer.x, lastPointer.y)) return true;
        }

        if (lastKey && now - lastKey.t < KEY_WINDOW_MS) {
            const t = lastKey.target;
            if (t instanceof Node && t !== document.body && t !== document.documentElement &&
                (t === el || t.contains(el) || el.contains(t))) {
                return true;
            }
        }
        return false;
    }

    function blockedError() {
        return new DOMException("play() was blocked by AutoplayStopper", "NotAllowedError");
    }

    // ---- Patch play() ----
    const patched = {
        play() {
            if (state === "allow") return realPlay.apply(this, arguments);

            const intended = isUserIntended(this);
            if (intended) userStarted.add(this);

            if (state === "block") {
                return intended ? realPlay.apply(this, arguments) : Promise.reject(blockedError());
            }

            // State not known yet: decide once content.js reports it.
            const el = this, args = arguments;
            return stateReady.then(() =>
                (state === "allow" || intended) ? realPlay.apply(el, args) : Promise.reject(blockedError())
            );
        }
    }.play;

    Object.defineProperty(proto, "play", {
        value: patched,
        writable: true,
        configurable: true,
        enumerable: true
    });

    // ---- Catch playback not started via play() (autoplay attribute, native controls) ----
    document.addEventListener("play", (e) => {
        const el = e.target;
        if (!(el instanceof HTMLMediaElement) || state === "allow") return;

        if (isUserIntended(el)) {
            userStarted.add(el);
            return;
        }

        if (state === "block") {
            realPause.call(el);
        } else {
            stateReady.then(() => {
                if (state === "block" && !userStarted.has(el)) realPause.call(el);
            });
        }
    }, true);
})();
