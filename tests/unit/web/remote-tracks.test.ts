import assert from 'node:assert/strict';

import { test } from 'vite-plus/test';

import {
  collectLiveTracks,
  findUndecodableVideo,
  hasPresenter,
  hasRemoteVideo,
} from '../../../apps/web/src/lib/remote-tracks.ts';
import type { PlayableTrack, RoomLike } from '../../../apps/web/src/lib/remote-tracks.ts';

interface FakeTrack extends PlayableTrack {
  readonly name: string;
}

const track = (name: string, kind: 'audio' | 'video'): FakeTrack => ({ kind, name, readyState: 'live' });

// LiveKit emits TrackUnsubscribed while the departing publication is still in the participant's
// Maps and still holds its track (RemoteTrackPublication.setTrack emits before clearing it). The
// Track itself stays `live`, only disabled, so it renders black frames.
const presenterRoom = (...tracks: FakeTrack[]): RoomLike<FakeTrack> => {
  const all = new Map(tracks.map((entry) => [entry.name, { track: { mediaStreamTrack: entry } }]));
  const video = new Map([...all].filter(([, pub]) => pub.track.mediaStreamTrack.kind === 'video'));
  return {
    remoteParticipants: new Map([
      [
        'presenter-abc-123-def-1',
        { identity: 'presenter-abc-123-def-1', trackPublications: all, videoTrackPublications: video },
      ],
    ]),
  };
};

const spectator = (id: string) => ({
  identity: `spectator-abc-123-def-${id}`,
  trackPublications: new Map(),
  videoTrackPublications: new Map(),
});

test('a video the presenter just stopped no longer counts as the stream', () => {
  const audio = track('audio', 'audio');
  const stopped = track('screen', 'video');
  const room = presenterRoom(audio, stopped);

  assert.equal(hasRemoteVideo(room, stopped), false);
  assert.deepEqual(collectLiveTracks(room, stopped), [audio]);
});

test('switching sources leaves only the new video in the stream', () => {
  const audio = track('audio', 'audio');
  const previous = track('window', 'video');
  const next = track('screen', 'video');
  const room = presenterRoom(audio, previous, next);

  assert.equal(hasRemoteVideo(room, previous), true);
  assert.deepEqual(collectLiveTracks(room, previous), [audio, next]);
});

test('a new source replaces the old one in the stream as soon as it arrives', () => {
  const audio = track('audio', 'audio');
  const previous = track('window', 'video');
  const next = track('screen', 'video');
  const room = presenterRoom(audio, previous, next);

  assert.deepEqual(collectLiveTracks(room), [audio, next]);
});

test('an ended video is not a stream', () => {
  const audio = track('audio', 'audio');
  const ended: FakeTrack = { kind: 'video', name: 'old', readyState: 'ended' };

  assert.equal(hasRemoteVideo(presenterRoom(audio, ended)), false);
});

test('without a departing track every live subscription counts', () => {
  const audio = track('audio', 'audio');
  const video = track('screen', 'video');
  const ended: FakeTrack = { kind: 'video', name: 'old', readyState: 'ended' };
  const room = presenterRoom(audio, video, ended);

  assert.equal(hasRemoteVideo(room), true);
  assert.deepEqual(collectLiveTracks(room), [audio, video]);
});

test('other spectators in the room do not count as the presenter', () => {
  const withPresenter = presenterRoom(track('audio', 'audio'));
  const onlySpectators: RoomLike<FakeTrack> = {
    remoteParticipants: new Map([
      ['a', spectator('1')],
      ['b', spectator('2')],
    ]),
  };

  assert.equal(hasPresenter(withPresenter), true);
  assert.equal(hasPresenter(onlySpectators), false);
});

interface VideoPub {
  readonly trackSid: string;
  readonly mimeType?: string;
  readonly track?: unknown;
}

const videoRoom = (...publications: readonly VideoPub[]) => ({
  remoteParticipants: new Map([
    ['presenter', { videoTrackPublications: new Map(publications.map((pub) => [pub.trackSid, pub])) }],
  ]),
});

const chromeCodecs = ['video/VP8', 'video/H264', 'video/AV1', 'video/rtx'];

test('a codec missing from the browser is undecodable', () => {
  const room = videoRoom({ mimeType: 'video/H265', trackSid: 'TR_1' });

  assert.equal(findUndecodableVideo(room, chromeCodecs, new Set())?.trackSid, 'TR_1');
});

test('a codec the server refused is undecodable even if the browser lists it', () => {
  const room = videoRoom({ mimeType: 'video/AV1', trackSid: 'TR_1' });

  assert.equal(findUndecodableVideo(room, chromeCodecs, new Set()), undefined);
  assert.equal(findUndecodableVideo(room, chromeCodecs, new Set(['TR_1']))?.trackSid, 'TR_1');
});

test('a subscribed video is never undecodable', () => {
  const room = videoRoom({ mimeType: 'video/AV1', track: {}, trackSid: 'TR_1' });

  assert.equal(findUndecodableVideo(room, [], new Set(['TR_1'])), undefined);
});
