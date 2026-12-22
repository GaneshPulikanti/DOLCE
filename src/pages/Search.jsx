import React, { useEffect, useState, useRef } from 'react';
import { Search as SearchIcon, Music, Disc, ListMusic, User, Play, Pause, Sparkles, Heart, ListPlus } from 'lucide-react';
import { useLiveQuery } from 'dexie-react-hooks';
import { searchCatalog, fetchSearchSuggestions } from '../services/catalog';
import { TrackCard } from '../components/TrackCard';
import { CoverImage } from '../components/CoverImage';
import { useSearchStore } from '../store/useSearchStore';
import { usePlayerStore } from '../store/usePlayerStore';

import { CollectionModal } from '../components/CollectionModal';
import { db, toggleFavorite, addRecentSearch } from '../services/db';

const EMPTY_RESULTS = { topResult: null, songs: [], albums: [], playlists: [], artists: [] };

export const Search = () => {
  const { searchQuery, setSearchQuery, filterCategory, setFilterCategory } = useSearchStore();
  const playTrack = usePlayerStore((s) => s.playTrack);
  const addToQueue = usePlayerStore((s) => s.addToQueue);
  const togglePlayPause = usePlayerStore((s) => s.togglePlayPause);
  const currentTrack = usePlayerStore((s) => s.currentTrack);
  const isPlaying = usePlayerStore((s) => s.isPlaying);
  const [catalogResults, setCatalogResults] = useState(EMPTY_RESULTS);
  const [loading, setLoading] = useState(false);
  const [selectedCollection, setSelectedCollection] = useState(null);
  const [isCollectionOpen, setIsCollectionOpen] = useState(false);
  const [suggestions, setSuggestions] = useState([]);
  const [showSuggestions, setShowSuggestions] = useState(false);
  const searchBoxRef = useRef(null);
  const suppressSuggestRef = useRef(false);

  const favoriteIds = useLiveQuery(async () => {
    const all = await db.favorites.toArray();
    return new Set(all.map(f => f.id));
  }) || new Set();

  // Close autocomplete dropdown on outside click
  useEffect(() => {
    const handleOutside = (e) => {
      if (searchBoxRef.current && !searchBoxRef.current.contains(e.target)) {
        setShowSuggestions(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, []);

  // Live Predictive Search Autocomplete (Spotify-style)
  useEffect(() => {
    if (!searchQuery || searchQuery.trim().length < 2) {
      setSuggestions([]);
      setShowSuggestions(false);
      return;
    }

    if (suppressSuggestRef.current) {
      suppressSuggestRef.current = false;
      return;
    }

    let isCurrent = true;
    const timer = setTimeout(async () => {
      const sugs = await fetchSearchSuggestions(searchQuery.trim());
      if (isCurrent && sugs && sugs.length > 0) {
        setSuggestions(sugs);
        setShowSuggestions(true);
      }
    }, 150);

    return () => {
      isCurrent = false;
      clearTimeout(timer);
    };
  }, [searchQuery]);

  useEffect(() => {
    if (!searchQuery || !searchQuery.trim()) {
      setCatalogResults(EMPTY_RESULTS);
      setLoading(false);
      return;
    }

    let isCurrentRequest = true;
    setLoading(true);

    const timer = setTimeout(async () => {
      const trimmed = searchQuery.trim();
      addRecentSearch(trimmed);
      const res = await searchCatalog(trimmed);
      if (isCurrentRequest) {
        setCatalogResults(res || EMPTY_RESULTS);
        setLoading(false);
      }
    }, 320);

    return () => {
      isCurrentRequest = false;
      clearTimeout(timer);
    };
  }, [searchQuery]);

  const handleSelectSuggestion = (sug) => {
    suppressSuggestRef.current = true;
    setSearchQuery(sug);
    setShowSuggestions(false);
  };

  // Spotify-Authentic Matte Solid Colors (No AI gradients, no icons)
  const popularGenres = [
    { name: 'Telugu Hits', query: 'Telugu Top Hits', bgColor: 'bg-[#8d67ab]' },
    { name: 'Hindi Melodies', query: 'Hindi Melodies Hits', bgColor: 'bg-[#e8115b]' },
    { name: 'English Pop', query: 'English Pop Songs', bgColor: 'bg-[#148a08]' },
    { name: 'Tamil Beats', query: 'Tamil Hits', bgColor: 'bg-[#bc5900]' },
    { name: 'Punjabi Energy', query: 'Punjabi Hits', bgColor: 'bg-[#d84000]' },
    { name: 'Romantic Love', query: 'Romantic Love Songs', bgColor: 'bg-[#dc148c]' },
    { name: 'Lofi & Chill', query: 'Chill Lofi Songs', bgColor: 'bg-[#27856a]' },
    { name: 'Workout & Gym', query: 'Workout Motivation Songs', bgColor: 'bg-[#7d4b32]' },
    { name: 'Devotional', query: 'Devotional Songs', bgColor: 'bg-[#503750]' },
    { name: 'Party & EDM', query: 'Party Dance Hits', bgColor: 'bg-[#8400e7]' },
  ];

  const categories = [
    { id: 'all', label: 'All Results' },
    { id: 'songs', label: 'Tracks' },
    { id: 'albums', label: 'Albums' },
    { id: 'playlists', label: 'Playlists' },
    { id: 'artists', label: 'Artists' },
  ];

  const hasAnyResults = Boolean(catalogResults.topResult) ||
                        catalogResults.songs.length > 0 ||
                        catalogResults.albums.length > 0 ||
                        catalogResults.playlists.length > 0 ||
                        catalogResults.artists.length > 0;

  return (
    <div className="w-full min-h-screen pb-40 px-4 lg:px-12 pt-6 flex flex-col gap-6 font-['Plus_Jakarta_Sans']">
      {/* Search Header */}
      <div className="flex flex-col gap-4">
        <h1 className="text-2xl lg:text-3xl font-black text-white tracking-tight">Search</h1>

        {/* Search Input Bar (No autoFocus so mobile keyboard does not pop up automatically) */}
        <div ref={searchBoxRef} className="relative w-full max-w-2xl">
          <div className="relative w-full flex items-center">
            <SearchIcon size={20} className="absolute left-4 text-white/40 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onFocus={() => { if (suggestions.length > 0) setShowSuggestions(true); }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === 'Escape') setShowSuggestions(false);
              }}
              placeholder="What do you want to play?"
              className="w-full h-12 pl-11 pr-5 rounded-2xl bg-white/5 border border-white/15 text-sm text-white placeholder-white/40 focus:outline-none focus:border-white/40 focus:bg-white/10 transition-all font-medium shadow-inner"
            />
            {searchQuery && (
              <button
                onClick={() => { setSearchQuery(''); setShowSuggestions(false); }}
                className="absolute right-4 text-xs font-bold text-white/50 hover:text-white transition-colors"
              >
                Clear
              </button>
            )}
          </div>

          {/* Live Autocomplete Suggestions Dropdown (Like Spotify) */}
          {showSuggestions && suggestions.length > 0 && (
            <div className="absolute top-14 left-0 right-0 z-30 rounded-2xl bg-[#141416]/95 border border-white/15 backdrop-blur-2xl shadow-2xl p-1.5 flex flex-col gap-0.5">
              {suggestions.map((sug, idx) => (
                <div
                  key={idx}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    handleSelectSuggestion(sug);
                  }}
                  className="flex items-center gap-3 px-3.5 py-2.5 rounded-xl hover:bg-white/10 text-sm font-semibold text-white/85 hover:text-white cursor-pointer transition-colors"
                >
                  <SearchIcon size={15} className="text-white/40 flex-shrink-0" />
                  <span className="truncate">{sug}</span>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Category Filter Chips (Shown when searching) */}
        {searchQuery && (
          <div className="flex items-center gap-2 overflow-x-auto pb-2 no-scrollbar">
            {categories.map((cat) => (
              <button
                key={cat.id}
                onClick={() => setFilterCategory(cat.id)}
                className={`px-4 py-2 rounded-full text-xs font-semibold whitespace-nowrap transition-all duration-200 ${
                  filterCategory === cat.id
                    ? 'bg-white text-black font-bold shadow-lg shadow-white/10 scale-105'
                    : 'bg-white/5 border border-white/10 text-white/70 hover:text-white hover:bg-white/10'
                }`}
              >
                {cat.label}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* ── SPOTIFY MATTE GENRES GRID (Shown when search is empty) ── */}
      {!searchQuery && (
        <div className="flex flex-col gap-4 mt-2">
          <h2 className="text-lg lg:text-xl font-extrabold text-white flex items-center gap-2">
            <span>Browse Popular Genres & Languages</span>
          </h2>

          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3.5 sm:gap-5">
            {popularGenres.map((genre, idx) => (
              <div
                key={idx}
                onClick={() => setSearchQuery(genre.query)}
                className={`group relative h-24 sm:h-28 rounded-2xl ${genre.bgColor} p-4 flex flex-col justify-start overflow-hidden cursor-pointer shadow-lg transition-all duration-200 hover:scale-[1.02] border border-white/10`}
              >
                <span className="text-base sm:text-lg font-black text-white leading-tight font-['Plus_Jakarta_Sans'] drop-shadow-sm z-10">
                  {genre.name}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Loading Skeletons */}
      {loading ? (
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4 lg:gap-6 mt-4">
          {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((i) => (
            <div key={i} className="h-52 rounded-2xl bg-white/5 animate-pulse" />
          ))}
        </div>
      ) : hasAnyResults ? (
        <div className="flex flex-col gap-10 mt-2">

          {/* ── SPOTIFY-STYLE TOP RESULT + TOP 4 SONGS ROW ── */}
          {filterCategory === 'all' && (catalogResults.topResult || catalogResults.songs.length > 0) && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
              {/* Left Column: Top Result Hero Card */}
              {catalogResults.topResult && (
                <section className={`${catalogResults.songs.length > 0 ? 'lg:col-span-5' : 'lg:col-span-12'} flex flex-col gap-3`}>
                  <h2 className="text-xl font-bold text-white flex items-center gap-2">
                    <Sparkles size={19} className="text-pink-400" />
                    <span>Top Result</span>
                  </h2>

                  <div
                    onClick={() => {
                      if (catalogResults.topResult.type === 'song') {
                        if (currentTrack?.id === catalogResults.topResult.id) {
                          togglePlayPause();
                        } else {
                          playTrack(catalogResults.topResult, [catalogResults.topResult]);
                        }
                      } else {
                        setSelectedCollection(catalogResults.topResult);
                        setIsCollectionOpen(true);
                      }
                    }}
                    className="group relative rounded-3xl glass-panel p-5 sm:p-6 bg-white/[0.04] hover:bg-white/[0.08] border border-white/12 transition-all duration-300 cursor-pointer flex flex-col justify-between gap-5 shadow-2xl min-h-[220px]"
                  >
                    <div className="flex items-start justify-between gap-4">
                      <div className={`relative flex-shrink-0 overflow-hidden shadow-2xl ${
                        catalogResults.topResult.type === 'artist'
                          ? 'w-24 h-24 rounded-full border-2 border-white/20'
                          : 'w-24 h-24 rounded-2xl bg-black/40 border border-white/10'
                      }`}>
                        <CoverImage
                          src={catalogResults.topResult.artworkUrl}
                          trackId={catalogResults.topResult.id}
                          alt={catalogResults.topResult.title || catalogResults.topResult.name}
                          className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-500"
                          iconSize={28}
                        />
                      </div>

                      <div className="w-12 h-12 rounded-full bg-white text-black flex items-center justify-center shadow-xl group-hover:scale-110 active:scale-95 transition-all flex-shrink-0">
                        {catalogResults.topResult.type === 'song' && currentTrack?.id === catalogResults.topResult.id && isPlaying ? (
                          <Pause size={20} fill="black" />
                        ) : (
                          <Play size={20} fill="black" className="ml-0.5" />
                        )}
                      </div>
                    </div>

                    <div className="flex flex-col min-w-0">
                      <h3 className="text-xl sm:text-2xl font-black text-white truncate font-['Plus_Jakarta_Sans'] group-hover:text-pink-300 transition-colors">
                        {catalogResults.topResult.title || catalogResults.topResult.name}
                      </h3>
                      <div className="flex items-center gap-2 mt-1.5 text-xs sm:text-sm text-white/60 truncate font-medium">
                        <span className="px-2 py-0.5 rounded-full bg-white/10 text-[10px] font-extrabold uppercase tracking-wider text-white/85 flex-shrink-0">
                          {catalogResults.topResult.type === 'artist' ? 'Artist' : catalogResults.topResult.type === 'album' ? 'Album' : catalogResults.topResult.type === 'playlist' ? 'Playlist' : 'Song'}
                        </span>
                        <span className="truncate">
                          {catalogResults.topResult.artistName || catalogResults.topResult.subtitle || ''}
                        </span>
                      </div>
                    </div>
                  </div>
                </section>
              )}

              {/* Right Column: Top 4 Matching Songs (Isolated Radio Play on Click) */}
              {catalogResults.songs.length > 0 && (
                <section className={`${catalogResults.topResult ? 'lg:col-span-7' : 'lg:col-span-12'} flex flex-col gap-3`}>
                  <div className="flex items-center justify-between">
                    <h2 className="text-xl font-bold text-white flex items-center gap-2">
                      <Music size={19} className="text-pink-400" />
                      <span>Songs</span>
                    </h2>
                    {catalogResults.songs.length > 4 && (
                      <button
                        onClick={() => setFilterCategory('songs')}
                        className="text-xs font-bold text-white/50 hover:text-white transition-colors"
                      >
                        Show all ({catalogResults.songs.length})
                      </button>
                    )}
                  </div>

                  <div className="flex flex-col gap-1.5 rounded-3xl glass-panel p-2 bg-white/[0.025] border border-white/10">
                    {catalogResults.songs.slice(0, 4).map((track) => {
                      const isActive = currentTrack?.id === track.id;
                      const isFav = favoriteIds.has(track.id);
                      return (
                        <div
                          key={track.id}
                          onClick={() => {
                            if (isActive) {
                              togglePlayPause();
                            } else {
                              playTrack(track, [track]);
                            }
                          }}
                          className={`group flex items-center justify-between gap-3 p-2.5 rounded-2xl cursor-pointer transition-all ${
                            isActive ? 'bg-white/12 border border-white/15' : 'hover:bg-white/[0.07] border border-transparent'
                          }`}
                        >
                          <div className="flex items-center gap-3 min-w-0 flex-1">
                            <div className="relative w-11 h-11 rounded-xl overflow-hidden bg-black/40 flex-shrink-0">
                              <CoverImage
                                src={track.artworkUrl}
                                trackId={track.id}
                                alt={track.title}
                                className="w-full h-full object-cover"
                                iconSize={18}
                              />
                              <div className={`absolute inset-0 bg-black/50 flex items-center justify-center transition-opacity ${isActive ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'}`}>
                                {isActive && isPlaying ? (
                                  <Pause size={16} fill="white" className="text-white" />
                                ) : (
                                  <Play size={16} fill="white" className="text-white ml-0.5" />
                                )}
                              </div>
                            </div>
                            <div className="flex flex-col min-w-0">
                              <span className={`text-sm font-bold truncate ${isActive ? 'text-pink-400' : 'text-white group-hover:text-pink-200'}`}>
                                {track.title}
                              </span>
                              <span className="text-xs text-white/50 truncate">
                                {track.artistName}
                              </span>
                            </div>
                          </div>

                          <div className="flex items-center gap-1.5 flex-shrink-0">
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                toggleFavorite(track);
                              }}
                              title={isFav ? 'Remove from Liked Songs' : 'Save to Liked Songs'}
                              className={`p-1.5 rounded-full transition-colors ${
                                isFav ? 'text-pink-500' : 'text-white/30 hover:text-white opacity-0 group-hover:opacity-100'
                              }`}
                            >
                              <Heart size={15} fill={isFav ? 'currentColor' : 'none'} />
                            </button>
                            <button
                              onClick={(e) => {
                                e.stopPropagation();
                                addToQueue(track);
                              }}
                              title="Add to Queue"
                              className="p-1.5 rounded-full text-white/40 hover:text-white hover:bg-white/10 transition-colors"
                            >
                              <ListPlus size={15} />
                            </button>
                            <span className="text-xs font-medium text-white/40 w-10 text-right tabular-nums">
                              {track.duration || '3:30'}
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}
            </div>
          )}

          {/* ── SONGS GRID (Full list in 'Tracks' tab, or remaining songs in 'All') ── */}
          {((filterCategory === 'songs' && catalogResults.songs.length > 0) ||
            (filterCategory === 'all' && catalogResults.songs.length > 4)) && (
            <section className="flex flex-col gap-4">
              <h2 className="text-xl font-bold text-white flex items-center gap-2">
                <Music size={20} className="text-pink-400" />
                <span>{filterCategory === 'songs' ? 'Songs' : 'More Matching Tracks'}</span>
              </h2>
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4 lg:gap-6">
                {(filterCategory === 'songs' ? catalogResults.songs : catalogResults.songs.slice(4)).map((track) => (
                  <TrackCard key={track.id} track={track} queue={[track]} />
                ))}
              </div>
            </section>
          )}

          {/* ── ALBUMS SECTION ── */}
          {(filterCategory === 'all' || filterCategory === 'albums') && catalogResults.albums.length > 0 && (
            <section className="flex flex-col gap-4">
              <h2 className="text-xl font-bold text-white flex items-center gap-2">
                <Disc size={20} className="text-purple-400" />
                <span>Albums</span>
              </h2>
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4 lg:gap-6">
                {catalogResults.albums.map((album) => (
                  <div
                    key={album.id}
                    onClick={() => {
                      setSelectedCollection({ ...album, type: 'album' });
                      setIsCollectionOpen(true);
                    }}
                    className="group relative rounded-2xl glass-panel p-3 bg-white/[0.03] border border-white/10 hover:bg-white/[0.08] hover:border-white/25 transition-all duration-300 cursor-pointer flex flex-col gap-2.5 shadow-lg"
                  >
                    <div className="relative aspect-square w-full rounded-xl overflow-hidden bg-black/40">
                      <CoverImage
                        src={album.artworkUrl}
                        trackId={album.id}
                        alt={album.title}
                        className="w-full h-full object-cover transition-transform duration-500 group-hover:scale-105"
                        iconSize={28}
                      />
                      <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity duration-300 flex items-center justify-center">
                        <div className="w-12 h-12 rounded-full bg-white text-black flex items-center justify-center shadow-xl scale-90 group-hover:scale-100 transition-transform">
                          <Play size={20} fill="black" className="ml-0.5" />
                        </div>
                      </div>
                    </div>
                    <div className="flex flex-col min-w-0">
                      <h4 className="text-sm font-bold text-white truncate group-hover:text-purple-300 transition-colors">
                        {album.title}
                      </h4>
                      <p className="text-xs text-white/50 truncate mt-0.5">
                        {album.artistName || album.subtitle}
                      </p>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* ── PLAYLISTS SECTION ── */}
          {(filterCategory === 'all' || filterCategory === 'playlists') && catalogResults.playlists.length > 0 && (
            <section className="flex flex-col gap-4">
              <h2 className="text-xl font-bold text-white flex items-center gap-2">
                <ListMusic size={20} className="text-blue-400" />
                <span>Playlists</span>
              </h2>
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4 lg:gap-6">
                {catalogResults.playlists.map((playlist) => (
                  <div
                    key={playlist.id}
                    onClick={() => {
                      setSelectedCollection({ ...playlist, type: 'playlist' });
                      setIsCollectionOpen(true);
                    }}
                    className="group relative rounded-2xl glass-panel p-3 bg-white/[0.03] border border-white/10 hover:bg-white/[0.08] hover:border-white/25 transition-all duration-300 cursor-pointer flex flex-col gap-2.5 shadow-lg"
                  >
                    <div className="relative aspect-square w-full rounded-xl overflow-hidden bg-black/40">
                      <CoverImage
                        src={playlist.artworkUrl}
                        trackId={playlist.id}
                        alt={playlist.title}
                        className="w-full h-full object-cover transition-transform duration-500 group-hover:scale-105"
                        iconSize={28}
                      />
                      <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity duration-300 flex items-center justify-center">
                        <div className="w-12 h-12 rounded-full bg-white text-black flex items-center justify-center shadow-xl scale-90 group-hover:scale-100 transition-transform">
                          <Play size={20} fill="black" className="ml-0.5" />
                        </div>
                      </div>
                    </div>
                    <div className="flex flex-col min-w-0">
                      <h4 className="text-sm font-bold text-white truncate group-hover:text-blue-300 transition-colors">
                        {playlist.title}
                      </h4>
                      <p className="text-xs text-white/50 truncate mt-0.5">
                        {playlist.author || playlist.subtitle}
                      </p>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* ── ARTISTS SECTION ── */}
          {(filterCategory === 'all' || filterCategory === 'artists') && catalogResults.artists.length > 0 && (
            <section className="flex flex-col gap-4">
              <h2 className="text-xl font-bold text-white flex items-center gap-2">
                <User size={20} className="text-emerald-400" />
                <span>Artists</span>
              </h2>
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4 lg:gap-6">
                {catalogResults.artists.map((artist) => (
                  <div
                    key={artist.id}
                    onClick={() => {
                      setSelectedCollection({ ...artist, type: 'artist' });
                      setIsCollectionOpen(true);
                    }}
                    className="group relative rounded-2xl glass-panel p-4 bg-white/[0.03] border border-white/10 hover:bg-white/[0.08] transition-all duration-300 cursor-pointer flex flex-col items-center text-center gap-3 shadow-lg"
                  >
                    <div className="relative w-28 h-28 rounded-full overflow-hidden border-2 border-white/20 group-hover:border-white/50 transition-all shadow-md">
                      <CoverImage
                        src={artist.artworkUrl}
                        trackId={artist.id}
                        alt={artist.name}
                        className="w-full h-full object-cover transition-transform duration-500 group-hover:scale-110"
                        iconSize={28}
                      />
                    </div>
                    <div className="flex flex-col items-center min-w-0">
                      <h4 className="text-sm font-bold text-white truncate w-full group-hover:text-emerald-300 transition-colors">
                        {artist.name}
                      </h4>
                      <p className="text-[11px] text-white/50 truncate mt-0.5">
                        {artist.subtitle || 'Artist'}
                      </p>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

        </div>
      ) : (
        searchQuery && (
          <div className="flex flex-col items-center justify-center py-20 text-center text-white/50">
            <Music size={48} className="mb-4 text-white/30" />
            <h3 className="text-lg font-bold text-white mb-1">No results found</h3>
            <p className="text-xs">Try searching for a different track, album, playlist, or artist name</p>
          </div>
        )
      )}

      {/* Collection & Artist Detail Modal */}
      <CollectionModal
        collection={selectedCollection}
        isOpen={isCollectionOpen}
        onClose={() => setIsCollectionOpen(false)}
      />
    </div>
  );
};
