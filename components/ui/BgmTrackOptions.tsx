import { groupBgmTracksByCategory } from '@/lib/media-core/bgm-category';

export function BgmTrackOptions<T extends { id: string; category?: string | null }>({
  tracks,
  getLabel,
}: {
  tracks: readonly T[];
  getLabel: (track: T) => string;
}) {
  return groupBgmTracksByCategory(tracks).map((group) => (
    <optgroup key={group.category || '__uncategorized__'} label={group.label}>
      {group.tracks.map((track) => (
        <option key={track.id} value={track.id}>{getLabel(track)}</option>
      ))}
    </optgroup>
  ));
}
