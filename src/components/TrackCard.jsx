import React, { useState, useEffect, useCallback, memo } from 'react';
import { Play, Pause, Heart, ListPlus, Check } from 'lucide-react';
import { usePlayerStore } from '../store/usePlayerStore';
import { db, toggleFavorite, onFavoritesChange } from '../services/db';
import { CoverImage } from './CoverImage';

// Shared single-query Favorites cache so 140+ mounted cards never fire 140+ IndexedDB queries
let cachedFavIds = null;
let favLoadPromise = null;
const favSubscribers = new Set();

function ensureFavCache() {
  if (cachedFavIds) return Promise.resolve(cachedFavIds);
  if (!favLoadPromise) {
    favLoadPromise = db.favorites
      .toCollection()
      .primaryKeys()
      .then((keys) => {
        cachedFavIds = new Set(keys);
        favSubscribers.forEach((fn) => fn());
        return cachedFavIds;
      })
      .catch(() => {
        cachedFavIds = new Set();
        return cachedFavIds;
      });

    onFavoritesChange((trackId, isLiked) => {
      if (!cachedFavIds) return;
      if (isLiked) cachedFavIds.add(trackId);
      else cachedFavIds.delete(trackId);
      favSubscribers.forEach((fn) => fn(trackId));
    });
  }
  return favLoadPromise;
}

function useIsFavorite(trackId) {
  const [liked, setLiked] = useState(() => (cachedFavIds ? cachedFavIds.has(trackId) : false));

  useEffect(() => {
    let active = true;
    const sync = (changedId) => {
      if (!active || !cachedFavIds) return;
      if (changedId && changedId !== trackId) return;
      setLiked(cachedFavIds.has(trackId));
    };

    favSubscribers.add(sync);
    if (cachedFavIds) {
      setLiked(cachedFavIds.has(trackId));
    } else {
      ensureFavCache().then(() => sync());
    }

    return () => {
      active = false;
      favSubscribers.delete(sync);
    };
  }, [trackId]);

  return [liked, setLiked];
}

export const TrackCard = memo(({ track, queue = [] }) => {
  // Fine-grained selectors: cards never re-render on 400ms currentTime progress ticks
  const isCurrent = usePlayerStore((s) => s.currentTrack?.id === track.id);
  const isCurrentPlaying = usePlayerStore((s) => s.isPlaying && s.currentTrack?.id === track.id);
  const playTrack = usePlayerStore((s) => s.playTrack);
  const togglePlayPause = usePlayerStore((s) => s.togglePlayPause);
  const addToQueue = usePlayerStore((s) => s.addToQueue);

  const [liked, setLiked] = useIsFavorite(track.id);
  const [addedQueue, setAddedQueue] = useState(false);

  const effectiveQueue = queue && queue.length > 0 ? queue : [track];

  const handleCardClick = useCallback(() => {
    playTrack(track, effectiveQueue);
  }, [playTrack, track, effectiveQueue]);

  const handlePlayClick = useCallback(
    (e) => {
      e.stopPropagation();
      if (isCurrent) {
        togglePlayPause();
      } else {
        playTrack(track, effectiveQueue);
      }
    },
    [isCurrent, togglePlayPause, playTrack, track, effectiveQueue]
  );

  const handleLikeClick = useCallback(
    async (e) => {
      e.stopPropagation();
      const newStatus = await toggleFavorite(track);
      setLiked(newStatus);
    },
    [track, setLiked]
  );

  const handleAddToQueueClick = useCallback(
    (e) => {
      e.stopPropagation();
      addToQueue(track);
      setAddedQueue(true);
      setTimeout(() => setAddedQueue(false), 2000);
    },
    [addToQueue, track]
  );

  return (
    <div
      onClick={handleCardClick}
      className={`group relative glass-panel border border-white/10 p-3 rounded-2xl flex flex-col cursor-pointer transition-[background-color,border-color,transform] duration-200 bg-white/[0.04] hover:bg-white/[0.09] hover:-translate-y-1 ${
        isCurrent ? 'border-white/40 ring-1 ring-white/30' : ''
      }`}
    >
      {/* Artwork Container (Enforces 1:1 HD Square Cover) */}
      <div className="relative aspect-square w-full rounded-xl overflow-hidden mb-3 bg-[#0d0d0d] flex items-center justify-center border border-white/5">
        <CoverImage
          src={track.artworkUrl}
          trackId={track.id}
          alt={track.title}
          className="w-full h-full object-cover transition-transform duration-300 group-hover:scale-105"
          loading="lazy"
          iconSize={32}
          showBrand
        />

        {/* Play Button Overlay */}
        <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity duration-200 flex items-center justify-center">
          <button
            onClick={handlePlayClick}
            className="w-12 h-12 rounded-full bg-white text-black flex items-center justify-center shadow-xl transform scale-90 group-hover:scale-100 hover:scale-105 transition-transform"
          >
            {isCurrentPlaying ? <Pause size={22} fill="black" /> : <Play size={22} fill="black" className="ml-1" />}
          </button>
        </div>

        {/* Add to Queue Badge (Top Left) */}
        <button
          onClick={handleAddToQueueClick}
          title="Add to Queue"
          className="absolute top-2 left-2 p-1.5 rounded-full bg-black/70 text-white/80 hover:text-blue-400 transition-opacity opacity-0 group-hover:opacity-100"
        >
          {addedQueue ? <Check size={14} className="text-emerald-400" /> : <ListPlus size={14} />}
        </button>

        {/* Favorite Heart Badge (Top Right) */}
        <button
          onClick={handleLikeClick}
          title={liked ? 'Remove from Favorites' : 'Add to Favorites'}
          className="absolute top-2 right-2 p-1.5 rounded-full bg-black/70 text-white/80 hover:text-pink-500 transition-opacity opacity-0 group-hover:opacity-100"
        >
          <Heart size={14} fill={liked ? '#ec4899' : 'none'} color={liked ? '#ec4899' : 'currentColor'} />
        </button>
      </div>

      {/* Track Metadata */}
      <div className="flex flex-col min-w-0">
        <h4 className="text-xs lg:text-sm font-bold text-white truncate font-['Plus_Jakarta_Sans']">
          {track.title}
        </h4>
        <p className="text-[11px] text-white/50 truncate mt-0.5 font-medium font-['Plus_Jakarta_Sans']">
          {track.artistName}
        </p>
      </div>
    </div>
  );
});

TrackCard.displayName = 'TrackCard';
