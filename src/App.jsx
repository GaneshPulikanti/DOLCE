import React, { useEffect, useState } from 'react';
import { Navbar } from './components/Navbar';
import { BottomNav } from './components/BottomNav';
import { PlayerBar } from './components/PlayerBar';
import { GlassDrawer } from './components/GlassDrawer';
import { AboutModal } from './components/AboutModal';
import { JamModal } from './components/JamModal';
import { Home } from './pages/Home';
import { Search } from './pages/Search';
import { Library } from './pages/Library';
import { TasteProfile } from './pages/TasteProfile';
import { useSearchStore } from './store/useSearchStore';
import { usePlayerStore } from './store/usePlayerStore';
import { useJamStore, initJamAutoRestore } from './store/useJamStore';
import { extractArtworkColor } from './services/colorExtractor';

export const App = () => {
  const activeTab = useSearchStore((s) => s.activeTab);
  const currentTrackId = usePlayerStore((s) => s.currentTrack?.id);
  const currentArtworkUrl = usePlayerStore((s) => s.currentTrack?.artworkUrl);
  const [themePalette, setThemePalette] = useState(null);
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [isAboutOpen, setIsAboutOpen] = useState(false);

  useEffect(() => {
    initJamAutoRestore();
  }, []);

  useEffect(() => {
    if (currentArtworkUrl) {
      extractArtworkColor(currentArtworkUrl).then(setThemePalette);
    }
  }, [currentArtworkUrl, currentTrackId]);


  const orb1Style = themePalette ? {
    background: `radial-gradient(circle, ${themePalette.dominant} 0%, rgba(0, 0, 0, 0) 75%)`
  } : {};

  const orb2Style = themePalette ? {
    background: `radial-gradient(circle, ${themePalette.glow} 0%, rgba(0, 0, 0, 0) 75%)`
  } : {};

  return (
    <div className="relative w-full h-full min-h-screen bg-[#050505] text-white flex flex-col overflow-hidden selection:bg-white/20 selection:text-white font-['Plus_Jakarta_Sans']">
      {/* Background Ambient Orbs */}
      <div className="bg-glow-container pointer-events-none">
        <div className="bg-glow-orb-1 transition-all duration-1000 opacity-20" style={orb1Style} />
        <div className="bg-glow-orb-2 transition-all duration-1000 opacity-20" style={orb2Style} />
      </div>

      {/* Slide-over Side Glass Drawer */}
      <GlassDrawer 
        isOpen={isDrawerOpen} 
        onClose={() => setIsDrawerOpen(false)} 
        onOpenAbout={() => setIsAboutOpen(true)}
      />

      {/* About DOLCE Information Modal */}
      <AboutModal 
        isOpen={isAboutOpen} 
        onClose={() => setIsAboutOpen(false)} 
      />

      {/* DOLCE Jam Co-Listening Modal */}
      <JamModal />

      {/* Top App Bar Header */}
      <Navbar 
        onOpenDrawer={() => setIsDrawerOpen(true)} 
        onOpenAbout={() => setIsAboutOpen(true)}
      />

      {/* Main Page Area */}
      <main 
        className="relative z-10 flex-1 w-full max-w-7xl mx-auto overflow-y-auto overflow-x-hidden no-scrollbar"
      >
        <div className="w-full min-h-full">
          {activeTab === 'home' && <Home />}
          {activeTab === 'search' && <Search />}
          {activeTab === 'library' && <Library />}
          {activeTab === 'profile' && <TasteProfile />}
        </div>
      </main>

      {/* Persistent Mini Player & Expanded Player Modal */}
      <PlayerBar themePalette={themePalette} />

      {/* Curved Liquid Bottom Tab Navigation */}
      <BottomNav />
    </div>
  );
};

export default App;
