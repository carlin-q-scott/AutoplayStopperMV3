// -------------------------
// AutoplayStopper Content Script
// -------------------------

class AutoplayStopper {
    constructor() {
        this.debugEnabled = false;
        this.blockingEnabled = true; // Default to true until loaded
        this.settings = {
            extensionEnabled: true,
            globalBehavior: "block",
            siteSettings: {}
        };

        this.mutationTimeout = null;
        this.pendingMutations = [];

        this.init();
    }

    dlog(...args) {
        if (this.debugEnabled) console.log("[AutoplayStopper]", ...args);
    }

    async init() {
        // 1. Load Debug Flag
        const localData = await chrome.storage.local.get({ debugEnabled: false });
        this.debugEnabled = !!localData.debugEnabled;

        // 2. Load Settings
        const syncData = await chrome.storage.sync.get({
            extensionEnabled: true,
            globalBehavior: "block",
            siteSettings: {}
        });
        this.settings = syncData;
        this.updateBlockingState();

        // 3. Listeners
        this.setupStorageListeners();
        this.setupDomListeners();

        // 4. Initial Sweep
        if (this.blockingEnabled) {
            this.scrubTree(document);
            this.dlog("Initial sweep complete");
        }
    }

    updateBlockingState() {
        // 1. Master Switch
        if (!this.settings.extensionEnabled) {
            this.blockingEnabled = false;
            this.dlog("Extension disabled via master switch");
            this.broadcastState();
            return;
        }

        // 2. Site Specific Settings
        const hostname = location.hostname;
        let status = this.settings.globalBehavior; // Default

        // Find most specific match
        let longestMatchLength = 0;
        for (const [domain, setting] of Object.entries(this.settings.siteSettings)) {
            if (hostname === domain || hostname.endsWith("." + domain)) {
                if (domain.length > longestMatchLength) {
                    longestMatchLength = domain.length;
                    status = setting;
                }
            }
        }

        // 3. Determine final state
        // If status is "allow", blocking is FALSE.
        // If status is "block", blocking is TRUE.
        this.blockingEnabled = (status === "block");
        this.dlog(`Blocking state updated: ${this.blockingEnabled ? "ENABLED" : "DISABLED"} (Site status: ${status})`);
        this.broadcastState();
    }

    // Tell main_world.js (which patches play() in the page's world) whether to block.
    // Play gating and user-intent detection live there, because the page's own
    // HTMLMediaElement.prototype.play cannot be patched from this isolated world.
    broadcastState() {
        document.dispatchEvent(new CustomEvent("autoplaystopper:state", {
            detail: this.blockingEnabled ? "block" : "allow"
        }));
    }

    setupStorageListeners() {
        chrome.storage.onChanged.addListener((changes, area) => {
            if (area === "local" && changes.debugEnabled) {
                this.debugEnabled = changes.debugEnabled.newValue;
            }

            if (area === "sync") {
                if (changes.extensionEnabled) this.settings.extensionEnabled = changes.extensionEnabled.newValue;
                if (changes.globalBehavior) this.settings.globalBehavior = changes.globalBehavior.newValue;
                if (changes.siteSettings) this.settings.siteSettings = changes.siteSettings.newValue;

                this.updateBlockingState();
            }
        });
    }

    setupDomListeners() {
        // Mutation Observer with Throttling
        const mo = new MutationObserver((muts) => {
            if (!this.blockingEnabled) return;

            for (const m of muts) {
                for (const node of m.addedNodes) {
                    if (!(node instanceof Element)) continue;

                    if (node instanceof HTMLMediaElement) this.scrubMedia(node);
                    else if (node instanceof HTMLIFrameElement) this.scrubIframe(node);

                    // Only scan subtree if it's a container that might have media
                    // This is a heuristic. 
                    if (node.tagName !== "SCRIPT" && node.tagName !== "STYLE") {
                        this.scrubTree(node);
                    }
                }
            }
        });

        mo.observe(document.documentElement || document, { childList: true, subtree: true });
    }

    scrubMedia(el) {
        if (!(el instanceof HTMLMediaElement)) return;
        if (!this.blockingEnabled) return;

        // Remove attributes
        if (typeof AUTOPLAY_ATTRIBUTES !== 'undefined') {
            AUTOPLAY_ATTRIBUTES.forEach(a => {
                try { el.removeAttribute(a); } catch { }
            });
        }
    }

    scrubIframe(el) {
        if (!(el instanceof HTMLIFrameElement)) return;
        if (!this.blockingEnabled) return;

        const src = el.getAttribute("src");
        if (!src) return;

        try {
            const u = new URL(src, location.href);
            let changed = false;

            if (typeof AUTOPLAY_ATTRIBUTES !== 'undefined') {
                AUTOPLAY_ATTRIBUTES.forEach(a => {
                    if (u.searchParams.has(a)) {
                        u.searchParams.delete(a);
                        changed = true;
                    }
                });
            }

            if (changed) {
                el.setAttribute("src", u.href);
                this.dlog("Cleaned iframe src:", src, "→", u.href);
            }
        } catch { }
    }

    scrubTree(root) {
        root.querySelectorAll("video, audio, iframe").forEach(el => {
            if (el instanceof HTMLIFrameElement) this.scrubIframe(el);
            else this.scrubMedia(el);
        });

        // Shadow DOM
        root.querySelectorAll("*").forEach(el => {
            if (el.shadowRoot) {
                this.scrubTree(el.shadowRoot);
            }
        });
    }
}

// Instantiate
new AutoplayStopper();
