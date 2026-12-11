import { SharePointClient } from './sharepoint.js';
/** A Stream / OneDrive / SharePoint video link: a `/:v:/` sharing link, stream.aspx, or a video file path. */
export declare function isVideoLink(url: string): boolean;
/** The link as the shares API takes it: `u!` + unpadded base64url of the URL. */
export declare function shareId(url: string): string;
/** stream.aspx?id=<server-relative path>: the file's own URL, which the shares API resolves. */
export declare function videoFileUrl(url: string): string;
export type TranscriptCue = {
    start: number;
    speaker?: string;
    text: string;
};
/** Parses WebVTT as Teams / Stream writes it (`<v Speaker>text</v>` cues). */
export declare function parseVtt(vtt: string): TranscriptCue[];
/** One paragraph per turn: a speaker's consecutive cues are joined, stamped with where the turn starts. */
export declare function renderTranscript(title: string, url: string, cues: TranscriptCue[]): string;
export type VideoTranscript = {
    title: string;
    markdown: string;
    transcripts: number;
    language?: string;
};
/** Finds the video behind the link and fetches its (first) transcript. */
export declare function fetchVideoTranscript(client: SharePointClient, url: string): Promise<VideoTranscript>;
/** Writes <dir>/sharepoint/video-<title>/transcript.md; `changed` false when it was already there as is. */
export declare function saveTranscript(outputDir: string, t: VideoTranscript): {
    path: string;
    changed: boolean;
};
//# sourceMappingURL=sharepointVideo.d.ts.map