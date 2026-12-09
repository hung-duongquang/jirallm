// Meeting recordings and other videos on SharePoint / OneDrive (Stream): their transcript as Markdown.
// Through the same browser session as SharePoint pages (`jirallm sharepoint:auth`, one per host: a
// recording in someone's OneDrive lives on <tenant>-my.sharepoint.com).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { SharePointClient } from './sharepoint.js';

const VIDEO_EXT = /\.(mp4|mov|m4v|webm|wmv|avi|mkv)$/i;

/** A Stream / OneDrive / SharePoint video link: a `/:v:/` sharing link, stream.aspx, or a video file path. */
export function isVideoLink(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (!/\.sharepoint\.com$/i.test(u.hostname)) return false;
  const p = decodeURIComponent(u.pathname);
  if (/^\/:v:\//i.test(p)) return true;
  if (/\/_layouts\/15\/stream\.aspx$/i.test(p)) return true;
  return VIDEO_EXT.test(p);
}

/** The link as the shares API takes it: `u!` + unpadded base64url of the URL. */
export function shareId(url: string): string {
  return `u!${Buffer.from(url, 'utf8').toString('base64').replace(/=+$/, '').replace(/\//g, '_').replace(/\+/g, '-')}`;
}

/** stream.aspx?id=<server-relative path>: the file's own URL, which the shares API resolves. */
export function videoFileUrl(url: string): string {
  const u = new URL(url);
  if (/\/_layouts\/15\/stream\.aspx$/i.test(u.pathname)) {
    const id = u.searchParams.get('id');
    if (id) return `${u.origin}${encodeURI(id)}`;
  }
  return url;
}

export type TranscriptCue = { start: number; speaker?: string; text: string };

/** Parses WebVTT as Teams / Stream writes it (`<v Speaker>text</v>` cues). */
export function parseVtt(vtt: string): TranscriptCue[] {
  const cues: TranscriptCue[] = [];
  for (const block of vtt.replace(/\r\n/g, '\n').split(/\n{2,}/)) {
    const lines = block.split('\n');
    const at = lines.findIndex((l) => l.includes('-->'));
    if (at < 0) continue;
    const m = /(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})/.exec(lines[at]);
    if (!m) continue;
    const start = Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
    let speaker: string | undefined;
    const text = lines
      .slice(at + 1)
      .join(' ')
      .replace(/<v\s+([^>]+)>/gi, (_, s: string) => {
        speaker ??= s.trim();
        return '';
      })
      .replace(/<[^>]+>/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (text) cues.push({ start, ...(speaker && { speaker }), text });
  }
  return cues;
}

const clock = (s: number) => {
  const h = Math.floor(s / 3600);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${h ? `${h}:` : ''}${pad(Math.floor((s % 3600) / 60))}:${pad(Math.floor(s % 60))}`;
};

/** One paragraph per turn: a speaker's consecutive cues are joined, stamped with where the turn starts. */
export function renderTranscript(title: string, url: string, cues: TranscriptCue[]): string {
  const turns: TranscriptCue[] = [];
  for (const c of cues) {
    const last = turns.at(-1);
    if (last && last.speaker === c.speaker && last.text.length < 1500) last.text += ` ${c.text}`;
    else turns.push({ ...c });
  }
  const body = turns.map((t) => `**[${clock(t.start)}] ${t.speaker ?? 'Speaker'}:** ${t.text}`).join('\n\n');
  return `# ${title}\n\nTranscript · [Open the recording](${url})\n\n${body}\n`;
}

type DriveItem = { id: string; name?: string; parentReference?: { driveId?: string } };
type Transcript = { id: string; displayName?: string; languageTag?: string; temporaryDownloadUrl?: string; '@microsoft.graph.downloadUrl'?: string };

export type VideoTranscript = { title: string; markdown: string; transcripts: number; language?: string };

/** Finds the video behind the link and fetches its (first) transcript. */
export async function fetchVideoTranscript(client: SharePointClient, url: string): Promise<VideoTranscript> {
  const api = `${client.origin}/_api/v2.1`;
  const item = await client.json<DriveItem>(`${api}/shares/${shareId(videoFileUrl(url))}/driveItem?$select=id,name,parentReference`);
  const driveId = item.parentReference?.driveId;
  if (!driveId) throw new Error(`SharePoint did not say which drive holds ${item.name ?? url}.`);
  const base = `${api}/drives/${driveId}/items/${item.id}/media/transcripts`;
  const list = (await client.json<{ value?: Transcript[] }>(base)).value ?? [];
  const title = (item.name ?? 'Recording').replace(VIDEO_EXT, '');
  if (!list.length) throw new Error(`${title}: no transcript. Teams makes one only when transcription was on during the meeting.`);
  const t = list[0];
  const direct = t.temporaryDownloadUrl ?? t['@microsoft.graph.downloadUrl'];
  let vtt = '';
  for (const candidate of [direct, `${base}/${t.id}/content?format=vtt`, `${base}/${t.id}/streamContent?format=vtt`]) {
    if (!candidate) continue;
    try {
      vtt = (await client.download(candidate)).toString('utf8');
      if (vtt.includes('-->')) break;
    } catch {
      // Next way of getting it.
    }
  }
  if (!vtt.includes('-->')) throw new Error(`${title}: the transcript could not be downloaded.`);
  return { title, markdown: renderTranscript(title, url, parseVtt(vtt)), transcripts: list.length, ...(t.languageTag && { language: t.languageTag }) };
}

const slug = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^\w]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'recording';

/** Writes <dir>/sharepoint/video-<title>/transcript.md; `changed` false when it was already there as is. */
export function saveTranscript(outputDir: string, t: VideoTranscript): { path: string; changed: boolean } {
  const dir = path.join(outputDir, 'sharepoint', `video-${slug(t.title)}`);
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'transcript.md');
  const changed = !existsSync(file) || readFileSync(file, 'utf8') !== t.markdown;
  if (changed) writeFileSync(file, t.markdown);
  return { path: file, changed };
}
