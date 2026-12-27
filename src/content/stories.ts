import dayjs from 'dayjs';
import { checkType, downloadResource, getHighestResolutionImageUrl, getHighestResolutionVideoUrl, getUrlFromInfoApi, openInNewTab } from './utils/fn';
import { getMediaName } from './utils/filename';
import type { Stories } from '../types/stories';
import type { ReelsMedia } from '../types/global';
import { getParentSectionNode } from "./utils/dom";
import { CLASS_CUSTOM_BUTTON, MediaType, likeIconSelector, shareIconSelector } from "../constants";
import { storageCache } from './utils/storage';
import { carryReplyBarLift, handleStoriesVideoVolumeChange, handleVideoMaskClip, lowerReplyBar } from "./utils/video";
import { addCustomBtn } from './button';
import type { PageHandler } from './handlers';
import { highlightsOnClicked } from './highlights';

async function storyGetUrl(target: HTMLElement, sectionNode: any) {
    const res = await getUrlFromInfoApi(target);
    let url = res?.url;
    if (!url) {
        if (sectionNode.querySelector('video > source')) {
            url = sectionNode.querySelector('video > source').getAttribute('src');
        } else if (sectionNode.querySelector('img[decoding="sync"]')) {
            const img = sectionNode.querySelector('img[decoding="sync"]');
            url = img.srcset.split(/ \d+w/g)[0].trim(); // extract first src from srcset attr. of img
            if (url && url.length > 0) {
                return url;
            }
            url = sectionNode.querySelector('img[decoding="sync"]').getAttribute('src');
        } else if (sectionNode.querySelector('video')) {
            url = sectionNode.querySelector('video').getAttribute('src');
        }
    }
    return url;
}

// 递归搜索包含 rootView 的对象
function findRootView(obj: Record<string, any>): Record<string, any> | undefined {
    for (const key in obj) {
        if (key === 'rootView') {
            return obj[key];
        } else if (typeof obj[key] === 'object' && obj[key] !== null) {
            const result = findRootView(obj[key]);
            if (result) {
                return result;
            }
        }
    }
}

function findStories(obj: Record<string, any>): Stories.XdtApiV1FeedReelsMedia | undefined {
    for (const key in obj) {
        if (key === 'xdt_api__v1__feed__reels_media') {
            return obj[key];
        } else if (typeof obj[key] === 'object' && obj[key] !== null) {
            const result = findStories(obj[key]);
            if (result) {
                return result;
            }
        }
    }
}

// How long a new story gets to bring in its video before its reply bar settles.
const REPLY_BAR_SETTLE_DELAY = 200;

export class StoriesPageHandler implements PageHandler {
    private isHighLights = false
    private containerNode: Element | null = null
    // The reply bar on screen, to notice Instagram swapping it for the next story's.
    private replyBar: HTMLElement | null = null
    private replyBarObserver: MutationObserver | null = null
    private replyBarSettleTimer = 0

    match(url: URL) {
        return url.pathname.startsWith('/stories/');
    }

    private findWrapperDiv() {
        if (checkType() == "android") {
            return document.querySelector('body>div:not([hidden])>div>div>div:not([hidden])>div:not([hidden])>div>div>div>div')
        }
        return document.querySelector('body>div:not([hidden])>div>div>div:not([hidden])>div:not([hidden])>div>div section')
    }

    process() {
        this.isHighLights = window.location.pathname.startsWith('/stories/highlights/');
        const node = document.querySelector('section')?.querySelector('img[decoding="sync"]')?.nextSibling;
        if (node instanceof HTMLDivElement) {
            node.style.pointerEvents = 'none';
        }
        const wrapperDiv = this.findWrapperDiv()
        if (!wrapperDiv) {
            return;
        }
        this.containerNode = wrapperDiv
        const storyMenuBtn = wrapperDiv.querySelector('svg circle');
        if (storyMenuBtn && wrapperDiv?.getElementsByClassName(CLASS_CUSTOM_BUTTON).length === 0) {
            addCustomBtn(storyMenuBtn.parentNode?.parentNode?.parentNode?.parentNode?.parentNode, 'white');
        }
        this.handleVideo(wrapperDiv)
    }

    async onCustomButtonClick(target: HTMLAnchorElement) {
        if (this.isHighLights) {
            return highlightsOnClicked(target, this.containerNode);
        }
        const pathname = window.location.pathname;
        const pathnameArr = pathname.split('/').filter((e) => e);
        const posterName = pathnameArr[1];
        const { setting_format_use_indexing } = storageCache.settings;

        const handleMedia = (item: Stories.ReelsMedum, mediaIndex: number) => {
            const media = item.items[mediaIndex];
            if (!media) return false;
            if (dayjs.unix(media.expiring_at).isBefore(dayjs())) {
                return false;
            }
            const url = getHighestResolutionVideoUrl(media) ?? getHighestResolutionImageUrl(media);
            const final = (obj: any) => {
                if (target.className.includes('download-btn')) {
                    downloadResource({ ...obj, type: MediaType.Story });
                } else {
                    openInNewTab(obj.url);
                }
            };
            final({
                url: url,
                username: item.user.username,
                datetime: dayjs.unix(media.taken_at),
                id: setting_format_use_indexing ? item.id : media.pk,
                index: setting_format_use_indexing ? mediaIndex + 1 : undefined,
            });
            return true;
        };

        const { stories_reels_media, stories_user_ids, reels_media } = await chrome.storage.local.get([
            'stories_reels_media',
            'stories_user_ids',
            'reels_media'
        ]);

        const stories_reels_media_data: Map<string, Stories.ReelsMedum> = new Map(stories_reels_media || []);

        // no media_id in url
        if (pathnameArr.length === 2) {
            let mediaIndex = 0;
            const steps = target.parentElement!.firstElementChild!.querySelectorAll(':scope>div');
            // multiple media, find the media index
            if (steps.length > 1) {
                steps.forEach((item, index) => {
                    if (item.childNodes.length === 1) {
                        mediaIndex = index;
                    }
                });
            }

            const user_id = new Map(stories_user_ids || []).get(posterName);
            if (typeof user_id === 'string') {
                const item = stories_reels_media_data.get(user_id);
                if (item && steps.length === item.items.length) {
                    const result = handleMedia(item, mediaIndex);
                    if (result) return;
                }
            }

            // When the story page is loaded directly (or reloaded), the stories data is embedded
            // in the HTML instead of arriving via XHR, so it never reaches the cache. Read it from
            // the page, but only use the entry that belongs to the user in the URL, since after
            // in-app navigation the embedded data can be for a different user.
            for (const script of window.document.scripts) {
                try {
                    const innerHTML = script.innerHTML;
                    if (!innerHTML.includes('xdt_api__v1__feed__reels_media')) continue;
                    const res = findStories(JSON.parse(innerHTML));
                    const item = res?.reels_media.find(
                        (i) => i.user?.username === posterName || (typeof user_id === 'string' && i.id === user_id)
                    );
                    if (item && handleMedia(item, mediaIndex)) return;
                } catch {
                }
            }

            for (const script of window.document.scripts) {
                try {
                    const innerHTML = script.innerHTML;
                    const data = JSON.parse(innerHTML);
                    if (innerHTML.includes('rootView')) {
                        const rootViewData = findRootView(data);
                        const id = rootViewData?.props.media_owner_id || rootViewData?.props.id;
                        const item = stories_reels_media_data.get(id);
                        if (item) {
                            handleMedia(item, mediaIndex);
                            return;
                        }
                    }
                } catch {
                }
            }
        } else {
            const mediaId = pathnameArr.at(-1)!;

            for (const item of [...stories_reels_media_data.values()]) {
                for (let i = 0; i < item.items.length; i++) {
                    if (item.items[i].pk === mediaId) {
                        const result = handleMedia(item, i);
                        if (result) return;
                    }
                }
            }

            for (const script of window.document.scripts) {
                try {
                    const innerHTML = script.innerHTML;
                    const data = JSON.parse(innerHTML);
                    if (innerHTML.includes('xdt_api__v1__feed__reels_media')) {
                        const res = findStories(data);
                        if (res) {
                            handleMedia(
                                res.reels_media[0],
                                res.reels_media[0].items.findIndex((i) => i.pk === mediaId)
                            );
                            return;
                        }
                    }
                } catch {
                }
            }

            const item = (reels_media || []).find((i: ReelsMedia.ReelsMedum) => i.media_ids?.includes(mediaId));
            if (item) {
                handleMedia(item, item.media_ids.indexOf(mediaId));
                return;
            }
            const sectionNode = getParentSectionNode(target);
            if (!sectionNode) return;
            const url = await storyGetUrl(target, sectionNode);
            if (url) {
                const postTime = sectionNode.querySelector('time')?.getAttribute('datetime');
                if (target.className.includes('download-btn')) {
                    downloadResource({
                        url: url,
                        username: posterName,
                        datetime: dayjs(postTime),
                        id: getMediaName(url),
                        type: MediaType.Story,
                    });
                } else {
                    openInNewTab(url);
                }
            }
        }
    }

    private handleVideo(wrapperDiv: Element) {
        if (!storageCache.settings.setting_enable_video_controls) {
            return
        }

        const videos = wrapperDiv.querySelectorAll('video');
        const replyBar = this.findReplyBar(wrapperDiv);
        for (let i = 0; i < videos.length; i++) {
            const videoPlayerMaskDiv = videos[i].closest("section")?.querySelector('div[role="group"]')
            if (videoPlayerMaskDiv instanceof HTMLDivElement) {
                handleVideoMaskClip(videoPlayerMaskDiv, videos[i], {
                    onVolumeChange: handleStoriesVideoVolumeChange,
                    replyBar,
                })
            }
        }
        // A photo has no control bar to keep clear. Instagram keeps the next stories'
        // videos in the page as well, but without a box.
        const showsVideo = [...videos].some((video) => video.getBoundingClientRect().width > 0);
        if (replyBar && !showsVideo && !this.replyBarSettleTimer) lowerReplyBar(replyBar);
        this.followReplyBar(replyBar);
    }

    /**
     * Keep the reply bar steady from one story to the next.
     *
     * Every story gets a reply bar of its own, so the lift was lost at each story
     * change until the next pass came round. The new bar takes over the old one's place
     * before it is painted, and once the story has had a moment to bring in its video,
     * it either stays above the control strip or slides down. Touch layouts only lift
     * the bar for a moment after a tap, so they are left as they are.
     */
    private followReplyBar(replyBar: HTMLElement | null) {
        this.replyBar = replyBar;
        if (this.replyBarObserver || checkType() !== 'pc') return;
        this.replyBarObserver = new MutationObserver(() => {
            const previous = this.replyBar;
            if (!previous || previous.isConnected) return;
            if (!window.location.pathname.startsWith('/stories/') || !storageCache.settings.setting_enable_video_controls) {
                this.replyBar = null;
                return;
            }
            const wrapperDiv = this.findWrapperDiv();
            const next = wrapperDiv && this.findReplyBar(wrapperDiv);
            if (!next) return;
            this.replyBar = next;
            carryReplyBarLift(previous, next);
            window.clearTimeout(this.replyBarSettleTimer);
            this.replyBarSettleTimer = window.setTimeout(() => {
                this.replyBarSettleTimer = 0;
                const wrapperDiv = this.findWrapperDiv();
                if (wrapperDiv) this.handleVideo(wrapperDiv);
            }, REPLY_BAR_SETTLE_DELAY);
        });
        this.replyBarObserver.observe(document.body, { childList: true, subtree: true });
    }

    /**
     * The block pinned along the bottom of a story that holds the reply field and the
     * like and share buttons: the nearest absolutely positioned ancestor of whichever
     * of them the story has. Reshared stories have no share button, and some take no
     * replies.
     */
    private findReplyBar(wrapperDiv: Element): HTMLElement | null {
        const anchor = wrapperDiv.querySelector('textarea')
            ?? wrapperDiv.querySelector(shareIconSelector)
            ?? wrapperDiv.querySelector(likeIconSelector);
        for (let node = anchor?.parentElement; node && node !== wrapperDiv; node = node.parentElement) {
            if (getComputedStyle(node).position === 'absolute') return node;
        }
        return null;
    }
}
