import { describe, expect, it } from 'vitest';
import { SharePointClient } from './sharepoint.js';
import { fetchVideoTranscript, isVideoLink, parseVtt, renderTranscript, shareId, videoFileUrl } from './sharepointVideo.js';

const REC = 'https://contoso-my.sharepoint.com/:v:/g/personal/anne_contoso_nl/IQAfreQ64lS_T7lMw';

const VTT = `WEBVTT

0a1b/12-0
00:00:03.120 --> 00:00:05.000
<v Annemiek Nelissen>Welcome everyone.</v>

0a1b/13-0
00:00:05.500 --> 00:00:07.000
<v Annemiek Nelissen>Koen, the new way of working?</v>

0a1b/14-0
00:01:02.000 --> 00:01:09.000
<v Koen Brinks>Creating code is no longer the problem.</v>
`;

describe('video links', () => {
  it('recognises recordings, not documents or pages', () => {
    expect(isVideoLink(REC)).toBe(true);
    expect(isVideoLink('https://contoso.sharepoint.com/sites/T/_layouts/15/stream.aspx?id=%2Fsites%2FT%2Fa.mp4')).toBe(true);
    expect(isVideoLink('https://contoso.sharepoint.com/sites/T/Shared%20Documents/demo.mp4')).toBe(true);
    expect(isVideoLink('https://contoso.sharepoint.com/:p:/s/T/IQAM')).toBe(false);
    expect(isVideoLink('https://contoso.sharepoint.com/sites/T/SitePages/Home.aspx')).toBe(false);
    expect(isVideoLink('https://example.com/a.mp4')).toBe(false);
  });

  it('encodes a link for the shares API and opens stream.aspx as its file', () => {
    expect(shareId('https://a/b?c')).toBe(`u!${Buffer.from('https://a/b?c').toString('base64url')}`);
    expect(videoFileUrl('https://contoso.sharepoint.com/sites/T/_layouts/15/stream.aspx?id=/sites/T/Rec 1.mp4')).toBe('https://contoso.sharepoint.com/sites/T/Rec%201.mp4');
  });
});

describe('transcript', () => {
  it('parses Teams WebVTT and joins a speaker\'s turn', () => {
    const cues = parseVtt(VTT);
    expect(cues).toEqual([
      { start: 3, speaker: 'Annemiek Nelissen', text: 'Welcome everyone.' },
      { start: 5, speaker: 'Annemiek Nelissen', text: 'Koen, the new way of working?' },
      { start: 62, speaker: 'Koen Brinks', text: 'Creating code is no longer the problem.' },
    ]);
    expect(renderTranscript('Update', REC, cues)).toContain(
      '**[00:03] Annemiek Nelissen:** Welcome everyone. Koen, the new way of working?\n\n**[01:02] Koen Brinks:** Creating code is no longer the problem.'
    );
  });

  it('resolves the link, lists the transcripts and downloads the first', async () => {
    const calls: string[] = [];
    const fake = (async (url: string) => {
      calls.push(url);
      const json = (o: unknown) => new Response(JSON.stringify(o), { status: 200 });
      if (url.includes('/shares/')) return json({ id: 'I1', name: 'Update 3-12.mp4', parentReference: { driveId: 'D1' } });
      if (url.endsWith('/media/transcripts')) return json({ value: [{ id: 'T1', languageTag: 'en-US' }] });
      if (url.includes('/transcripts/T1/content')) return new Response(VTT, { status: 200 });
      return new Response('nope', { status: 404 });
    }) as typeof fetch;
    const client = new SharePointClient({ cookie: 'FedAuth=x', origin: 'https://contoso-my.sharepoint.com' }, fake);
    const t = await fetchVideoTranscript(client, REC);
    expect(t.title).toBe('Update 3-12');
    expect(t.language).toBe('en-US');
    expect(t.markdown).toContain('Koen Brinks:** Creating code');
    expect(calls[1]).toBe('https://contoso-my.sharepoint.com/_api/v2.1/drives/D1/items/I1/media/transcripts');
  });

  it('says so when the meeting had no transcription', async () => {
    const fake = (async (url: string) =>
      new Response(JSON.stringify(url.includes('/shares/') ? { id: 'I', name: 'x.mp4', parentReference: { driveId: 'D' } } : { value: [] }), { status: 200 })) as typeof fetch;
    const client = new SharePointClient({ cookie: 'FedAuth=x', origin: 'https://contoso-my.sharepoint.com' }, fake);
    await expect(fetchVideoTranscript(client, REC)).rejects.toThrow(/no transcript/);
  });
});
