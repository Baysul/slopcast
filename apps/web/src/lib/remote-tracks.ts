// Structural views of LiveKit's Room, so this logic runs (and is tested) without a browser.
export interface PlayableTrack {
  readonly kind: string;
  readonly readyState: string;
}

interface RemoteTrackLike<T extends PlayableTrack> {
  readonly mediaStreamTrack: T;
}

interface PublicationLike<T extends PlayableTrack> {
  readonly track?: RemoteTrackLike<T>;
}

interface ParticipantLike<T extends PlayableTrack> {
  readonly identity: string;
  readonly trackPublications: ReadonlyMap<string, PublicationLike<T>>;
  readonly videoTrackPublications: ReadonlyMap<string, PublicationLike<T>>;
}

export interface RoomLike<T extends PlayableTrack> {
  readonly remoteParticipants: ReadonlyMap<string, ParticipantLike<T>>;
}

// LiveKit fires TrackUnsubscribed before it detaches the track from its publication, so a handler
// For that event passes the departing track to leave it out. Otherwise the player would keep it:
// LiveKit only disables a departing remote track (to reuse its transceiver), which renders black.
// Ended tracks belong to a closed connection and can never play again.
const isPlayable = <T extends PlayableTrack>(track: T | undefined, departing: T | undefined): track is T =>
  track !== undefined && track !== departing && track.readyState !== 'ended';

// The tracks the player should get: all audio, and only the newest video. A <video> shows its
// Stream's first video track, so a source switch must not leave the old one ahead of the new one.
export const collectLiveTracks = <T extends PlayableTrack>(room: RoomLike<T>, departing?: T): T[] => {
  const audio: T[] = [];
  let video: T | undefined = undefined;
  for (const participant of room.remoteParticipants.values()) {
    for (const pub of participant.trackPublications.values()) {
      const track = pub.track?.mediaStreamTrack;
      if (!isPlayable(track, departing)) {
        continue;
      }
      if (track.kind === 'video') {
        video = track;
      } else {
        audio.push(track);
      }
    }
  }
  return video === undefined ? audio : [...audio, video];
};

// Audio persists for the room lifetime; a live video publication means the presenter is sharing.
export const hasRemoteVideo = <T extends PlayableTrack>(room: RoomLike<T>, departing?: T): boolean =>
  [...room.remoteParticipants.values()].some((participant) =>
    [...participant.videoTrackPublications.values()].some((publication) =>
      isPlayable(publication.track?.mediaStreamTrack, departing),
    ),
  );

// The server names the presenter `presenter-<code>-…` and spectators `spectator-<code>-…`. Other
// Spectators are remote participants too, so an empty room is not how to tell the presenter left.
export const isPresenter = (participant: { readonly identity: string }): boolean =>
  participant.identity.startsWith('presenter-');

export const hasPresenter = <T extends PlayableTrack>(room: RoomLike<T>): boolean =>
  [...room.remoteParticipants.values()].some(isPresenter);

interface VideoPublicationLike {
  readonly trackSid: string;
  readonly mimeType?: string;
  readonly track?: unknown;
}

interface VideoRoomLike<P extends VideoPublicationLike> {
  readonly remoteParticipants: ReadonlyMap<string, { readonly videoTrackPublications: ReadonlyMap<string, P> }>;
}

// A video this browser cannot receive. LiveKit never subscribes to it, so without this check the
// Page would wait for the stream forever. The server can refuse a codec the browser supports
// (stock LiveKit does this for AV1 in Safari and Firefox), so a refusal counts too.
export const findUndecodableVideo = <P extends VideoPublicationLike>(
  room: VideoRoomLike<P>,
  receiverMimes: readonly string[],
  refusedSids: ReadonlySet<string>,
): P | undefined => {
  const receivable = receiverMimes.map((mime) => mime.toUpperCase());
  for (const participant of room.remoteParticipants.values()) {
    for (const publication of participant.videoTrackPublications.values()) {
      if (publication.track !== undefined) {
        continue;
      }
      if (refusedSids.has(publication.trackSid)) {
        return publication;
      }
      const codec = publication.mimeType?.toUpperCase().replace(/^VIDEO\//u, '');
      // An empty list means the browser did not say, not that it plays nothing.
      if (
        receivable.length > 0 &&
        codec !== undefined &&
        codec !== '' &&
        !receivable.some((mime) => mime.includes(codec))
      ) {
        return publication;
      }
    }
  }
  return undefined;
};
