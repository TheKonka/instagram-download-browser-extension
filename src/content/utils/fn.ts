import { MESSAGE_OPEN_URL } from '../../constants';
import { DownloadParams, getFilenameFromUrl } from './filename';

import { storageCache } from './storage';

// Instagram streams videos through Media Source Extensions, so a <video> element's src is a
// blob: handle bound to the page's player, not a file. It cannot be downloaded or opened in
// another tab; reaching one here means the real media URL could not be found.
function rejectBlobUrl(url: string) {
    if (!url.startsWith('blob:')) return false;
    console.error(`Refusing blob URL, the real media URL could not be found: ${url}`);
    alert('Could not find the media URL for this item. Try reloading the page and clicking again.');
    return true;
}

export async function openInNewTab(url: string) {
    if (rejectBlobUrl(url)) return;
    try {
        await chrome.runtime.sendMessage({ type: MESSAGE_OPEN_URL, data: url });
    } catch {
        window.open(url, '_blank', 'noopener,noreferrer');
    }
}

async function forceDownload(blob: string, filename: string, extension: string) {
    const { setting_format_replace_jpeg_with_jpg } = storageCache.settings;
    if (setting_format_replace_jpeg_with_jpg) {
        extension = extension.replace('jpeg', 'jpg');
    }
    const a = document.createElement('a');
    a.href = blob;
    a.download = `${filename}.${extension}`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
        a.remove();
        URL.revokeObjectURL(blob);
    }, 100);
}

const mediaInfoCache: Map<string, any> = new Map(); // key: media id, value: info json
const mediaIdCache: Map<string, string> = new Map(); // key: post id, value: media id

const findAppId = () => {
    const appIdPattern = /"X-IG-App-ID":"([\d]+)"/;
    const bodyScripts: NodeListOf<HTMLScriptElement> = document.querySelectorAll('body > script');
    for (let i = 0; i < bodyScripts.length; ++i) {
        const match = bodyScripts[i].text.match(appIdPattern);
        if (match) return match[1];
    }
    console.log('Cannot find app id');
    return null;
};

function findPostId(articleNode: HTMLElement) {
    const pathname = window.location.pathname;
    if (pathname.startsWith('/reels/')) {
        return pathname.split('/')[2];
    } else if (pathname.startsWith('/stories/')) {
        return pathname.split('/')[3];
    } else if (pathname.startsWith('/reel/')) {
        return pathname.split('/')[2];
    }
    const postIdPattern = /\/p\/([^/]+)\//;
    const aNodes = articleNode.querySelectorAll('a');
    for (let i = 0; i < aNodes.length; ++i) {
        const link = aNodes[i].getAttribute('href');
        if (link) {
            const match = link.match(postIdPattern);
            if (match) return match[1];
            const arr = link.split('/').filter(e => e);
            if (arr.length === 3 && arr[1] === "reel") {
                return arr[2]
            }
        }
    }
    return null;
}

const findMediaId = async (postId: string) => {
    const mediaIdPattern = /instagram:\/\/media\?id=(\d+)|["' ]media_id["' ]:["' ](\d+)["' ]/;
    const match = window.location.href.match(/www.instagram.com\/stories\/[^/]+\/(\d+)/);
    if (match) return match[1];
    if (!mediaIdCache.has(postId)) {
        const postUrl = `https://www.instagram.com/p/${postId}/`;
        const resp = await fetch(postUrl);
        const text = await resp.text();
        const idMatch = text.match(mediaIdPattern);
        if (!idMatch) return null;
        let mediaId = null;
        for (let i = 0; i < idMatch.length; ++i) {
            if (idMatch[i]) mediaId = idMatch[i];
        }
        if (!mediaId) return null;
        mediaIdCache.set(postId, mediaId);
    }
    return mediaIdCache.get(postId);
};

export const getHighestResolutionVideoUrl = (item: Record<string, any>) => {
    if (!Array.isArray(item.video_versions) || item.video_versions.length === 0) {
        return undefined;
    }
    return [...item.video_versions]
        .sort((a, b) => (b.width ?? 0) * (b.height ?? 0) - (a.width ?? 0) * (a.height ?? 0))[0].url;
};

export const getHighestResolutionImageUrl = (item: Record<string, any>) => {
    const candidates = item.image_versions2?.candidates;
    if (!Array.isArray(candidates) || candidates.length === 0) {
        return undefined;
    }
    return [...candidates]
        .sort((a, b) => (b.width ?? 0) * (b.height ?? 0) - (a.width ?? 0) * (a.height ?? 0))[0].url;
};

export const getImgOrVideoUrl = (item: Record<string, any>) => {
    return getHighestResolutionVideoUrl(item) ?? getHighestResolutionImageUrl(item);
};

export const getDataFromAPI = async (articleNode: HTMLElement) => {
    try {
        const appId = findAppId();
        if (!appId) {
            console.log('Cannot find appid');
            return null;
        }
        const postId = findPostId(articleNode);
        if (!postId) {
            console.log('Cannot find post id');
            return null;
        }
        const mediaId = await findMediaId(postId);
        if (!mediaId) {
            console.log('Cannot find media id');
            return null;
        }
        if (!mediaInfoCache.has(mediaId)) {
            // i.instagram.com may answer HTTP 200 with {"status":"fail"} and no `items`,
            // so try the same-origin host first and validate the body, not just the status code.
            const hosts = ['https://www.instagram.com', 'https://i.instagram.com'];
            for (const host of hosts) {
                try {
                    const resp = await fetch(host + '/api/v1/media/' + mediaId + '/info/', {
                        method: 'GET',
                        headers: {
                            Accept: '*/*',
                            'X-IG-App-ID': appId,
                        },
                        credentials: 'include',
                        mode: 'cors',
                        referrerPolicy: 'no-referrer',
                    });

                    if (resp.status !== 200) {
                        console.log(`Fetch info API (${host}) failed with status code: ${resp.status}`);
                        continue;
                    }
                    const respJson = await resp.json();
                    if (respJson?.status !== 'ok' || !Array.isArray(respJson.items) || respJson.items.length === 0) {
                        console.log(`Fetch info API (${host}) returned no items: ${respJson?.message}`);
                        continue;
                    }
                    mediaInfoCache.set(mediaId, respJson);
                    break;
                } catch (err) {
                    console.log(`Fetch info API (${host}) threw: ${err}`);
                }
            }
            if (!mediaInfoCache.has(mediaId)) return null;
        }
        const infoJson = mediaInfoCache.get(mediaId);
        return infoJson.items[0];
    } catch (e: any) {
        console.log(`Uncaught in getUrlFromInfoApi(): ${e}\n${e.stack}`);
        return null;
    }
};

export const getUrlFromInfoApi = async (articleNode: HTMLElement, mediaIdx = 0): Promise<Record<string, any> | null> => {
    const data = await getDataFromAPI(articleNode);
    if (!data) return null;

    if ('carousel_media' in data) {
        // multi-media post
        const item = data.carousel_media[Math.max(mediaIdx, 0)];
        return {
            ...item,
            url: getImgOrVideoUrl(item),
            taken_at: data.taken_at,
            owner: item.owner?.username || data.owner?.username || "unknown",
            coauthor_producers: data.coauthor_producers?.map((i: any) => i.username) || [],
            origin_data: data,
        };
    } else {
        // single media post
        return {
            ...data,
            url: getImgOrVideoUrl(data),
            owner: data.owner?.username || "unknown",
            coauthor_producers: data.coauthor_producers?.map((i: any) => i.username) || [],
        };
    }
};

export async function downloadResource(params: DownloadParams) {
    const { url } = params
    if (rejectBlobUrl(url)) return;
    console.log(`Downloading ${url}`);
    const filename = await getFilenameFromUrl(params);

    fetch(url, {
        headers: new Headers({
            Origin: location.origin,
        }),
        mode: 'cors',
    })
        .then((response) => response.blob())
        .then((blob) => {
            const extension = blob.type.split('/').pop();
            const blobUrl = window.URL.createObjectURL(blob);
            forceDownload(blobUrl, filename, extension || 'jpg');
        })
        .catch((e) => console.error(e));
}

export const checkType = () => {
    if (navigator && navigator.userAgent && /Mobi|Android|iPhone/i.test(navigator.userAgent)) {
        if (navigator && navigator.userAgent && /(iPhone|iPad|iPod|iOS)/i.test(navigator.userAgent)) {
            return 'ios';
        } else {
            return 'android';
        }
    } else {
        return 'pc';
    }
};

export async function fetchHtml() {
    const resp = await fetch(window.location.href, {
        referrerPolicy: 'no-referrer',
    });
    const content = await resp.text();
    const parser = new DOMParser();
    const doc = parser.parseFromString(content, 'text/html');
    return doc.querySelectorAll('script');
}
