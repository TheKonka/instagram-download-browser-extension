import type { ReelsMedia } from '../types/global';
import { findValueByKey, saveHighlights, saveProfileReel, saveReels, saveStories } from './fn';
import { CONFIG_LIST, MESSAGE_OPEN_URL, DEFAULT_FILENAME_FORMAT, DEFAULT_DATETIME_FORMAT } from '../constants';

chrome.runtime.onInstalled.addListener(async () => {
    const result = await chrome.storage.sync.get(CONFIG_LIST);
    const defaults: Record<string, any> = {
        setting_format_filename: DEFAULT_FILENAME_FORMAT,
        setting_format_datetime: DEFAULT_DATETIME_FORMAT,
    };

    const updates: Record<string, any> = {};
    CONFIG_LIST.forEach((i) => {
        if (result[i] === undefined) {
            updates[i] = defaults[i] ?? true;
        }
    });

    if (Object.keys(updates).length > 0) {
        chrome.storage.sync.set(updates);
    }
});

chrome.runtime.onStartup.addListener(() => {
    chrome.storage.local.set({ stories_user_ids: [], id_to_username_map: [] });
});

chrome.runtime.onMessage.addListener((message, sender) => {
    console.log(message, sender);
    const { type, data } = message;
    if (type === MESSAGE_OPEN_URL) {
        chrome.tabs.create({ url: data, index: sender.tab!.index + 1 });
    }
    return false;
});

async function addThreads(data: any[]) {
    const { threads } = await chrome.storage.local.get(['threads']);
    const newMap = new Map(threads);
    for (const item of data) {
        const code = item?.post?.code;
        if (code) {
            newMap.set(code, item);
        }
    }
    await chrome.storage.local.set({ threads: Array.from(newMap) });
}

chrome.runtime.onMessageExternal.addListener((message, sender, sendResponse) => {
    // console.log(message, sender);
    const { type, data, api } = message;

    if (sender.origin === 'https://www.threads.com') {
        if (type === 'threads_searchResults') {
            data
                .split(/\s*for\s+\(;;\);\s*/)
                .filter((_: any) => _)
                .map(async (i: any) => {
                    try {
                        const result = findValueByKey(JSON.parse(i), 'searchResults');
                        if (result && Array.isArray(result.edges)) {
                            await addThreads(result.edges.map((i: any) => i.node.thread.thread_items).flat());
                        }
                    } catch {
                    }
                });
        } else {
            addThreads(data);
        }
        return false;
    }

    (async () => {
        if (type === 'stories') {
            const {
                stories_user_ids,
                id_to_username_map
            } = await chrome.storage.local.get(['stories_user_ids', 'id_to_username_map']);
            const nameToId = new Map(stories_user_ids);
            const idToName = new Map(id_to_username_map);
            nameToId.set(data.username, data.user_id);
            idToName.set(data.user_id, data.username);
            await chrome.storage.local.set({
                stories_user_ids: Array.from(nameToId),
                id_to_username_map: Array.from(idToName)
            });
        } else {
            try {
                const jsonData = JSON.parse(data);

                switch (api) {
                    case 'https://www.instagram.com/api/graphql':
                        // highlights (xdt_api__v1__feed__reels_media__connection) are now fetched from /api/graphql
                        saveHighlights(jsonData);
                        saveStories(jsonData);
                        break;
                    case 'https://www.instagram.com/graphql/query':
                        saveHighlights(jsonData);
                        saveReels(jsonData);
                        saveStories(jsonData);
                        saveProfileReel(jsonData);
                        break;
                    // presentation stories in home page top
                    case '/api/v1/feed/reels_media/?reel_ids=':
                        const { reels, reels_media } = await chrome.storage.local.get(['reels', 'reels_media']);
                        const newArr = (reels_media || []).filter(
                            (i: ReelsMedia.ReelsMedum) => !(jsonData as ReelsMedia.Root).reels_media.find((j) => j.id === i.id)
                        );
                        chrome.storage.local.set({
                            reels: Object.assign({}, reels, data.reels),
                            reels_media: [...newArr, ...jsonData.reels_media],
                        });
                        break;
                }
            } catch {
            }
        }
        sendResponse();
    })();

    return true;
});
