import type React from "react";
import { useEffect, useRef, useState } from "react";
import { Pause, Play, Volume2, VolumeX } from "lucide-react";

interface VideoCardMediaProps {
  src: string;
  naturalWidth: number;
  naturalHeight: number;
  title: string;
  stageEl: HTMLElement | null;
}

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const whole = Math.floor(seconds);
  const mins = Math.floor(whole / 60);
  const secs = whole % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

export const VideoCardMedia: React.FC<VideoCardMediaProps> = ({
  src,
  naturalWidth,
  naturalHeight,
  title,
  stageEl,
}) => {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const isVisibleRef = useRef(false);
  const userPausedRef = useRef(false);

  const [isPlaying, setIsPlaying] = useState(false);
  const [userPaused, setUserPaused] = useState(false);
  const [muted, setMuted] = useState(true);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);

  // Viewport-aware playback: auto-play while visible, auto-pause when scrolled/panned off-screen
  useEffect(() => {
    const wrap = wrapRef.current;
    const video = videoRef.current;
    if (!wrap || !video) return;

    const syncPlayback = () => {
      if (isVisibleRef.current && !document.hidden && !userPausedRef.current) {
        void video.play().catch(() => {
          // Ignore autoplay rejection
        });
      } else if (!video.paused) {
        video.pause();
      }
    };

    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry) return;
        isVisibleRef.current = entry.isIntersecting;
        syncPlayback();
      },
      {
        root: stageEl,
        threshold: 0.05,
      }
    );

    observer.observe(wrap);

    const onVisibilityChange = () => syncPlayback();
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (!video.paused) {
        video.pause();
      }
    };
  }, [stageEl]);

  const togglePlay = () => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) {
      userPausedRef.current = false;
      setUserPaused(false);
      void video.play().catch(() => {
        // Ignore play errors
      });
    } else {
      userPausedRef.current = true;
      setUserPaused(true);
      video.pause();
    }
  };

  const toggleMute = () => {
    const video = videoRef.current;
    const next = !muted;
    setMuted(next);
    if (video) {
      video.muted = next;
    }
  };

  const handleScrub = (e: React.ChangeEvent<HTMLInputElement>) => {
    const video = videoRef.current;
    const nextTime = Number(e.target.value);
    if (!Number.isFinite(nextTime)) return;
    setCurrentTime(nextTime);
    if (video) {
      video.currentTime = nextTime;
    }
  };

  const stopInteraction = (e: React.SyntheticEvent) => {
    e.stopPropagation();
  };

  return (
    <div ref={wrapRef} className="video-media-wrap">
      <video
        ref={videoRef}
        src={src}
        muted={muted}
        loop
        playsInline
        preload="metadata"
        aria-label={title}
        data-natural-width={naturalWidth}
        data-natural-height={naturalHeight}
        onLoadedMetadata={(e) => {
          const v = e.currentTarget;
          if (Number.isFinite(v.duration)) setDuration(v.duration);
        }}
        onCanPlay={(e) => {
          const v = e.currentTarget;
          if (isVisibleRef.current && !document.hidden && !userPausedRef.current && v.paused) {
            void v.play().catch(() => {
              // Ignore autoplay rejection
            });
          }
        }}
        onDurationChange={(e) => {
          const v = e.currentTarget;
          if (Number.isFinite(v.duration)) setDuration(v.duration);
        }}
        onTimeUpdate={(e) => {
          setCurrentTime(e.currentTarget.currentTime);
        }}
        onPlay={() => setIsPlaying(true)}
        onPause={() => setIsPlaying(false)}
      />

      <div
        className={`video-controls-bar ${userPaused || !isPlaying ? "always-visible" : ""}`}
        onPointerDown={stopInteraction}
        onPointerUp={stopInteraction}
        onClick={stopInteraction}
        onDoubleClick={stopInteraction}
        onContextMenu={stopInteraction}
      >
        <button
          type="button"
          className="video-ctrl-btn"
          title={isPlaying ? "Pause video" : "Play video"}
          aria-label={isPlaying ? `Pause ${title}` : `Play ${title}`}
          onClick={togglePlay}
        >
          {isPlaying ? <Pause size={12} /> : <Play size={12} />}
        </button>

        <input
          type="range"
          className="video-scrub"
          min={0}
          max={duration > 0 ? duration : 1}
          step={0.01}
          value={duration > 0 ? Math.min(currentTime, duration) : 0}
          disabled={duration <= 0}
          aria-label={`Seek ${title}`}
          onChange={handleScrub}
        />

        <span className="video-time" aria-hidden="true">
          {formatTime(currentTime)} / {formatTime(duration)}
        </span>

        <button
          type="button"
          className="video-ctrl-btn"
          title={muted ? "Unmute video" : "Mute video"}
          aria-label={muted ? `Unmute ${title}` : `Mute ${title}`}
          onClick={toggleMute}
        >
          {muted ? <VolumeX size={12} /> : <Volume2 size={12} />}
        </button>
      </div>
    </div>
  );
};
