'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Icon } from '@/components/ui/Icon';
import { toPreviewThumbnailUrl } from '@/lib/media-core/preview-thumbnail-url';

interface VideoJob {
  id: string;
  filename?: string;
  status: string;
  rejectedAt?: string | null;
}

interface Props {
  active?: boolean;
  videoUrl: string | null;
  posterUrl?: string | null;
  placeholderText: string;
  videoJobs: VideoJob[];
  currentJobId: string | null;
  playSignal: number;
  onNavigate: (jobId: string) => void;
  onClose: () => void;
}

const CONTROLS_HEIGHT = 60;

function formatTime(s: number): string {
  if (!isFinite(s) || isNaN(s)) return '0:00';
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${m}:${sec.toString().padStart(2, '0')}`;
}

export default function VideoGenerationPreview({ active = true, videoUrl, posterUrl, placeholderText, videoJobs, currentJobId, playSignal, onNavigate, onClose }: Props) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  const fitRef = useRef<HTMLDivElement>(null);
  const playerRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const controlsRef = useRef<HTMLDivElement>(null);
  const lastPlayRequest = useRef<{ videoUrl: string | null; currentJobId: string | null; playSignal: number } | null>(null);
  const pausedPlaySignal = useRef<number | undefined>(undefined);

  const [isPlaying, setIsPlaying] = useState(false);
  const [armedSelection, setArmedSelection] = useState<{ currentJobId: string | null; videoUrl: string | null } | null>(null);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [isMuted, setIsMuted] = useState(false);
  const playbackArmed = armedSelection?.currentJobId === currentJobId && armedSelection?.videoUrl === videoUrl;

  const succeededJobs = videoJobs.filter((j) => j.status === 'succeeded' && j.filename && !j.rejectedAt);
  const currentIndex = currentJobId ? succeededJobs.findIndex((j) => j.id === currentJobId) : -1;

  const applyStageSize = useCallback(() => {
    if (!active) return;
    const shell = shellRef.current;
    const player = playerRef.current;
    const stage = stageRef.current;
    const video = videoRef.current;
    if (!shell || !player || !stage) return;

    if (!video || !video.videoWidth || !video.videoHeight) {
      player.style.width = '';
      stage.style.height = '';
      return;
    }

    const naturalAspect = video.videoWidth / video.videoHeight;
    const rect = shell.getBoundingClientRect();
    const availableW = rect.width;
    const controlsHeight = controlsRef.current?.getBoundingClientRect().height || CONTROLS_HEIGHT;
    const availableH = Math.max(1, rect.height - controlsHeight - 2);
    const containerAspect = availableW / availableH;

    let w: number;
    let h: number;
    if (naturalAspect >= containerAspect) {
      w = availableW;
      h = availableW / naturalAspect;
    } else {
      h = availableH;
      w = availableH * naturalAspect;
    }

    // 竖视频在小窗口中可能比控制条更窄；给控制条保留宽度，避免换行后
    // 反复挤占视频高度，产生越算越小的 ResizeObserver 反馈。
    player.style.width = `${Math.floor(Math.max(w, Math.min(320, availableW)))}px`;
    stage.style.height = `${Math.floor(h)}px`;
    video.style.width = `${Math.floor(w)}px`;
    video.style.height = `${Math.floor(h)}px`;
    video.style.margin = '0 auto';
  }, [active]);

  useLayoutEffect(() => {
    const video = videoRef.current;
    if (!active) video?.pause();
    return () => video?.pause();
  }, [active, videoUrl]);

  useLayoutEffect(() => {
    const previous = lastPlayRequest.current;
    lastPlayRequest.current = { videoUrl, currentJobId, playSignal };
    if (!active) {
      pausedPlaySignal.current = playSignal;
      return;
    }
    if (playSignal <= 0) {
      pausedPlaySignal.current = playSignal;
      return;
    }
    if (!videoUrl || !videoRef.current || pausedPlaySignal.current === playSignal) return;
    pausedPlaySignal.current = undefined;
    if (previous?.videoUrl === videoUrl && previous.currentJobId === currentJobId && previous.playSignal === playSignal) return;
    const video = videoRef.current;
    setArmedSelection({ currentJobId, videoUrl });
    video.currentTime = 0;
    setCurrentTime(0);
    setIsMuted(false);
    const playPromise = video.play();
    if (playPromise && typeof playPromise.catch === 'function') {
      playPromise.catch(() => {});
    }
  }, [active, videoUrl, currentJobId, playSignal]);

  useEffect(() => {
    if (!active || !shellRef.current) return;
    applyStageSize();
    const ro = new ResizeObserver(applyStageSize);
    ro.observe(shellRef.current);
    if (controlsRef.current) ro.observe(controlsRef.current);
    return () => ro.disconnect();
  }, [active, videoUrl, applyStageSize]);

  const handlePlayPause = useCallback(() => {
    const video = videoRef.current;
    if (!active || !video) return;
    if (video.paused) {
      pausedPlaySignal.current = undefined;
      setArmedSelection({ currentJobId, videoUrl });
      video.play().catch(() => {});
    }
    else video.pause();
  }, [active, currentJobId, videoUrl]);

  const handleSeek = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const video = videoRef.current;
    if (!video) return;
    setArmedSelection({ currentJobId, videoUrl });
    const t = Number(e.target.value);
    video.currentTime = t;
    setCurrentTime(t);
  }, [currentJobId, videoUrl]);

  const handleMuteToggle = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    video.muted = !video.muted;
    setIsMuted(video.muted);
  }, []);

  const resetPlaybackState = useCallback(() => {
    const video = videoRef.current;
    if (video) {
      video.pause();
      video.currentTime = 0;
      video.muted = false;
    }
    setIsPlaying(false);
    setCurrentTime(0);
    setDuration(0);
    setIsMuted(false);
    if (playerRef.current) playerRef.current.style.width = '';
    if (stageRef.current) stageRef.current.style.height = '';
  }, []);

  const handleClose = useCallback(() => {
    resetPlaybackState();
    onClose();
  }, [onClose, resetPlaybackState]);

  const displayCurrentTime = videoUrl ? currentTime : 0;
  const displayDuration = videoUrl ? duration : 0;
  const displayIsPlaying = Boolean(videoUrl && isPlaying);
  const displayIsMuted = Boolean(videoUrl && isMuted);
  const progressPct = displayDuration > 0 ? `${(displayCurrentTime / displayDuration) * 100}%` : '0%';

  return (
    <div ref={shellRef} className="video-preview-shell">
      <div ref={fitRef} className="video-preview-fit">
        <div ref={playerRef} className="video-player-wrap">
        <div ref={stageRef} className="video-stage">
          {videoUrl ? (
            <video
              key={videoUrl}
              ref={videoRef}
              src={videoUrl}
              poster={posterUrl ? toPreviewThumbnailUrl(posterUrl, 480) : undefined}
              preload={playbackArmed ? 'auto' : 'none'}
              data-video-preload={playbackArmed ? 'auto' : 'none'}
              playsInline
              className="video-player"
              onLoadStart={() => {
                setIsPlaying(false);
                setCurrentTime(0);
                setDuration(0);
                setIsMuted(false);
              }}
              onLoadedMetadata={applyStageSize}
              onPlay={(event) => {
                if (!active) event.currentTarget.pause();
                else setIsPlaying(true);
              }}
              onPause={() => setIsPlaying(false)}
              onTimeUpdate={() => setCurrentTime(videoRef.current?.currentTime ?? 0)}
              onDurationChange={() => setDuration(videoRef.current?.duration ?? 0)}
            />
          ) : (
            <div className="stage-placeholder">
              <Icon name="video" size={40} />
              <span>{placeholderText}</span>
            </div>
          )}
          {videoUrl && !playbackArmed && (
            <button type="button" className="stage-play-overlay" aria-label="播放视频" onClick={handlePlayPause}>
              <Icon name="play" size={36} />
            </button>
          )}
        </div>

        <div ref={controlsRef} className="stage-controls">
          <input
            type="range"
            className="sc-progress"
            aria-label="视频进度"
            aria-valuetext={`${formatTime(displayCurrentTime)} / ${formatTime(displayDuration)}`}
            style={{ '--pct': progressPct } as React.CSSProperties}
            min={0}
            max={displayDuration || 1}
            step={0.01}
            value={displayCurrentTime}
            onChange={handleSeek}
            disabled={!videoUrl}
          />
          <div className="sc-buttons">
            <button
              onClick={() => { if (currentIndex > 0) onNavigate(succeededJobs[currentIndex - 1].id); }}
              disabled={currentIndex <= 0}
              title="上一个"
              className="sc-step-btn"
            >
              <Icon name="skip-back" size={14} />
            </button>

            <button onClick={handlePlayPause} disabled={!videoUrl} title={displayIsPlaying ? '暂停' : '播放'} className="sc-play-btn">
              <Icon name={displayIsPlaying ? 'pause' : 'play'} size={14} />
            </button>
            <span className="sc-time">{formatTime(displayCurrentTime)} / {formatTime(displayDuration)}</span>

            <div className="sc-right">
              {currentJobId && succeededJobs.length > 1 && (
                <span className="sc-shot-label">{`${currentIndex + 1}/${succeededJobs.length}`}</span>
              )}
              <button onClick={handleMuteToggle} disabled={!videoUrl} title={displayIsMuted ? '取消静音' : '静音'} className="sc-icon-btn">
                {displayIsMuted ? (
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                    <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                    <line x1="23" y1="9" x2="17" y2="15" /><line x1="17" y1="9" x2="23" y2="15" />
                  </svg>
                ) : (
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                    <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                    <path d="M15.54 8.46a5 5 0 010 7.07" />
                    <path d="M19.07 4.93a10 10 0 010 14.14" />
                  </svg>
                )}
              </button>
              {videoUrl && (
                <button onClick={handleClose} title="关闭预览" className="sc-icon-btn">
                  <Icon name="close" size={13} />
                </button>
              )}
            </div>

            <button
              onClick={() => { if (currentIndex >= 0 && currentIndex < succeededJobs.length - 1) onNavigate(succeededJobs[currentIndex + 1].id); }}
              disabled={currentIndex < 0 || currentIndex >= succeededJobs.length - 1}
              title="下一个"
              className="sc-step-btn"
            >
              <Icon name="skip-forward" size={14} />
            </button>
          </div>
        </div>
        </div>
      </div>
    </div>
  );
}
