// -------------------------
// Background Service Worker
// -------------------------

const ICON_PATHS = {
    allowed: {
        "16": "icons/allow_16.png",
        "32": "icons/allow_32.png",
        "48": "icons/allow_48.png",
        "128": "icons/allow_128.png",
    },
    blocked: {
        "16": "icons/block_16.png",
        "32": "icons/block_32.png",
        "48": "icons/block_48.png",
        "128": "icons/block_128.png",
    },
    disabled: {
        "16": "icons/default_16.png",
        "32": "icons/default_32.png",
        "48": "icons/default_48.png",
        "128": "icons/default_128.png",
    }
};

// Sites the manifest covers. Every other site is an optional host permission
// the user grants from the popup or options page.
const STATIC_MATCHES = ["https://*.instagram.com/*"];
const DYNAMIC_SCRIPT_IDS = ["autoplaystopper-main-world", "autoplaystopper-isolated"];

// Default Settings
const DEFAULTS = {
    extensionEnabled: true,      // Master switch
    globalBehavior: "block",     // "block" or "allow"
    siteSettings: {}             // Map<hostname, "allow" | "block">
};

// On install, ensure default state and migrate from legacy
chrome.runtime.onInstalled.addListener(async () => {
    const syncData = await chrome.storage.sync.get(null);
    const localData = await chrome.storage.local.get(null);

    let newSettings = { ...DEFAULTS };
    let needsUpdate = false;

    // 1. Check for legacy "whitelist" (sync or local)
    const legacyWhitelist = syncData.whitelist || localData.whitelist;
    if (Array.isArray(legacyWhitelist) && legacyWhitelist.length > 0) {
        // Migrate whitelist -> siteSettings (ALLOW)
        legacyWhitelist.forEach(domain => {
            newSettings.siteSettings[domain] = "allow";
        });
        needsUpdate = true;
    }

    // 2. Check for legacy "autoplayStopperEnabled" (Master Switch)
    if (syncData.autoplayStopperEnabled !== undefined) {
        newSettings.extensionEnabled = syncData.autoplayStopperEnabled;
        needsUpdate = true;
    } else if (localData.autoplayStopperEnabled !== undefined) {
        newSettings.extensionEnabled = localData.autoplayStopperEnabled;
        needsUpdate = true;
    }

    // 3. Preserve existing new-style settings if they exist
    if (syncData.siteSettings) {
        newSettings = { ...newSettings, ...syncData };
        needsUpdate = false; // Already up to date presumably, unless we just merged legacy
    } else {
        // First time with new structure, force save
        needsUpdate = true;
    }

    if (needsUpdate) {
        // Remove legacy keys to avoid confusion? 
        // Ideally yes, but let's just overwrite with new structure.
        // We'll keep it simple and just set the new keys.
        await chrome.storage.sync.set(newSettings);
        await chrome.storage.sync.remove(["whitelist", "autoplayStopperEnabled"]); // Cleanup legacy
        console.log("Migrated settings to new format:", newSettings);
    }
});

// -------------------------
// Site access (optional host permissions)
// -------------------------

// Register the content scripts for every granted origin beyond the manifest's own.
// Calls are chained so overlapping events can't register the same script id twice.
let syncChain = Promise.resolve();
function syncContentScripts() {
    syncChain = syncChain.then(doSyncContentScripts, doSyncContentScripts);
    return syncChain;
}

async function doSyncContentScripts() {
    const { origins = [] } = await chrome.permissions.getAll();
    const matches = origins.filter(o => !STATIC_MATCHES.includes(o));

    const registered = await chrome.scripting.getRegisteredContentScripts({ ids: DYNAMIC_SCRIPT_IDS });

    // Already up to date: leave it alone, so a page loading right now never sees
    // a moment with the scripts unregistered (this runs on every worker start).
    const sameMatches = (s) => JSON.stringify([...s.matches].sort()) === JSON.stringify([...matches].sort());
    if (matches.length && registered.length === DYNAMIC_SCRIPT_IDS.length && registered.every(sameMatches)) return;

    if (registered.length) {
        await chrome.scripting.unregisterContentScripts({ ids: registered.map(s => s.id) });
    }
    if (!matches.length) return;

    const common = {
        matches,
        excludeMatches: STATIC_MATCHES, // already injected by the manifest
        allFrames: true,
        runAt: "document_start"
    };
    await chrome.scripting.registerContentScripts([
        { ...common, id: DYNAMIC_SCRIPT_IDS[0], js: ["main_world.js"], world: "MAIN" },
        { ...common, id: DYNAMIC_SCRIPT_IDS[1], js: ["constants.js", "content.js"] }
    ]);
}

async function hasSiteAccess(url) {
    try {
        return await chrome.permissions.contains({ origins: [new URL(url).origin + "/*"] });
    } catch {
        return false;
    }
}

async function refreshActiveTabIcon() {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tabs[0] && tabs[0].url) updateIcon(tabs[0].id, tabs[0].url);
}

// Sync every time the service worker starts, not only on install/startup events, so a
// missed event can't leave granted sites without the content scripts (for example,
// after an update keeps the all-sites access granted to older versions).
// onStartup is kept so the worker also runs at browser launch.
syncContentScripts();
chrome.runtime.onInstalled.addListener(() => syncContentScripts());
chrome.runtime.onStartup.addListener(() => syncContentScripts());

// Fires for grants from the popup/options page and from Chrome's own site-access menu.
chrome.permissions.onAdded.addListener(async ({ origins = [] }) => {
    await syncContentScripts();
    // The content scripts only run on new page loads, so reload the tab the user is looking at.
    const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    const tab = tabs[0];
    if (origins.length && tab && tab.url && tab.url.startsWith("http") && await hasSiteAccess(tab.url)) {
        chrome.tabs.reload(tab.id);
    }
    refreshActiveTabIcon();
});

chrome.permissions.onRemoved.addListener(async () => {
    await syncContentScripts();
    refreshActiveTabIcon();
});

// Update icon when a tab is updated
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo.status === "complete" && tab.url) {
        updateIcon(tabId, tab.url);
    }
});

// Update icon when active tab changes
chrome.tabs.onActivated.addListener(async (activeInfo) => {
    try {
        const tab = await chrome.tabs.get(activeInfo.tabId);
        if (tab && tab.url) {
            updateIcon(tab.id, tab.url);
        }
    } catch (err) {
        // Tab might be closed or inaccessible
    }
});

// Update icon when storage changes
chrome.storage.onChanged.addListener(async (changes, area) => {
    if (area === "sync") {
        refreshActiveTabIcon();
    }
});

// Core logic: set icon & title
async function updateIcon(tabId, url) {
    try {
        if (!url.startsWith("http")) {
            // Internal pages, etc.
            await chrome.action.setIcon({ tabId, path: ICON_PATHS["disabled"] });
            await chrome.action.setTitle({ tabId, title: "AutoplayStopper" });
            return;
        }

        if (!await hasSiteAccess(url)) {
            await chrome.action.setIcon({ tabId, path: ICON_PATHS["disabled"] });
            await chrome.action.setTitle({ tabId, title: "AutoplayStopper: Not enabled on this site" });
            return;
        }

        const data = await chrome.storage.sync.get(DEFAULTS);

        // 1. Master Switch
        if (!data.extensionEnabled) {
            await chrome.action.setIcon({ tabId, path: ICON_PATHS["disabled"] });
            await chrome.action.setTitle({ tabId, title: "AutoplayStopper: Disabled" });
            return;
        }

        // 2. Determine Site Status
        const hostname = new URL(url).hostname;
        let status = data.globalBehavior; // Default

        // Check specific site settings (exact match or subdomain)
        // We need to find the most specific match. 
        // For now, let's stick to the existing logic: check if hostname ends with a key.
        // But with a map, we should probably iterate keys.
        // Optimization: If we have many keys, this is slow. But usually < 100.

        // Check for exact match or parent domain match
        // e.g. "google.com" setting applies to "mail.google.com"
        // We prioritize the longest matching suffix.

        let longestMatchLength = 0;

        for (const [domain, setting] of Object.entries(data.siteSettings)) {
            if (hostname === domain || hostname.endsWith("." + domain)) {
                if (domain.length > longestMatchLength) {
                    longestMatchLength = domain.length;
                    status = setting;
                }
            }
        }

        if (status === "allow") {
            await chrome.action.setIcon({ tabId, path: ICON_PATHS["allowed"] });
            await chrome.action.setTitle({ tabId, title: "AutoplayStopper: Allowed" });
        } else {
            await chrome.action.setIcon({ tabId, path: ICON_PATHS["blocked"] });
            await chrome.action.setTitle({ tabId, title: "AutoplayStopper: Blocking" });
        }

    } catch (err) {
        console.error("Error updating icon:", err);
        chrome.action.setIcon({ tabId, path: ICON_PATHS["disabled"] });
    }
}
