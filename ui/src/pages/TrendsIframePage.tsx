import { useEffect } from "react";
import type { GalleryItem } from "@/api/gallery";
import { galleryMediaUrl, useGalleryVideoPlayback } from "@/components/gallery/use-gallery-video-playback";
import { hasReadyGalleryPublicMedia } from "@/lib/gallery-motion-cover";
import { useGalleryStore } from "@/stores/gallery-store";

function TrendsIframeCard({ item }: { item: GalleryItem }) {
  const posterUrl = item.directMediaType === "image" ? item.directMediaUrl : item.coverPosterUrl;
  const videoUrl = item.directMediaType === "video" ? item.directMediaUrl : item.coverVideoUrl;
  const playback = useGalleryVideoPlayback(`iframe-${item.id}`, videoUrl, { explicitOnly: true });
  const authorName = item.author?.displayName.trim() || null;
  if (!posterUrl && !videoUrl) return null;

  return (
    <article className="trends-iframe-card">
      <div ref={playback.containerRef} className="card-image">
        {posterUrl ? <img src={galleryMediaUrl(posterUrl)} alt={item.title} /> : null}
        {videoUrl ? (
          <video
            ref={playback.videoRef}
            muted
            loop
            playsInline
            preload="none"
            onCanPlay={playback.onCanPlay}
            onPlaying={playback.onPlaying}
            onError={playback.onError}
            className={playback.videoPlaying ? "card-video card-video-playing" : "card-video"}
          />
        ) : null}
        <button
          type="button"
          className="card-overlay"
          onClick={() => window.open(`${window.location.origin}/explore/p/${encodeURIComponent(item.id)}`, "_blank")}
        >
          <span className="overlay-btn">
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path
                d="M6 2H3a1 1 0 00-1 1v3M10 2h3a1 1 0 011 1v3M10 14h3a1 1 0 001-1v-3M6 14H3a1 1 0 01-1-1v-3"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            Preview
          </span>
        </button>
        {videoUrl && playback.showPlayPreview ? (
          <button
            type="button"
            className="card-play-preview"
            onClick={(event) => {
              event.stopPropagation();
              playback.playExplicitly();
            }}
          >
            Play preview
          </button>
        ) : null}
      </div>
      <div className="card-info">
        <h3 className="card-title">{item.title}</h3>
        {authorName ? <p className="card-creator">Created by {authorName}</p> : null}
        {item.prompt && <p className="card-prompt">{item.prompt}</p>}
      </div>
    </article>
  );
}

export function TrendsIframeGallery({ items }: { items: GalleryItem[] }) {
  const publicItems = items.filter(hasReadyGalleryPublicMedia);
  if (publicItems.length === 0) {
    return (
      <div style={{ textAlign: "center", padding: "80px 0", color: "#9CA3AF", fontSize: 15 }}>
        No trending pages yet.
      </div>
    );
  }

  return (
    <div className="trends-iframe-grid" style={{ display: "grid", gap: 24 }}>
      {publicItems.map((item) => (
        <TrendsIframeCard key={item.id} item={item} />
      ))}
    </div>
  );
}

export function TrendsIframePage() {
  const items = useGalleryStore((s) => s.items);
  const loading = useGalleryStore((s) => s.loading);
  const fetchPublished = useGalleryStore((s) => s.fetchPublished);

  useEffect(() => {
    fetchPublished();
  }, [fetchPublished]);

  // Post content height to parent so it can resize the iframe
  useEffect(() => {
    let lastH = 0;
    function postHeight() {
      const h = document.documentElement.scrollHeight;
      if (h !== lastH) {
        lastH = h;
        // Iframe embedded on arbitrary customer sites; parent origin unknown.
        // Payload ({type, height}) is non-sensitive so "*" target is acceptable.
        // nosemgrep
        window.parent.postMessage({ type: "somic-iframe-resize", height: h }, "*");
      }
    }
    // Observe body resizes
    const ro = new ResizeObserver(postHeight);
    ro.observe(document.body);
    // Observe DOM mutations (images loading, content appearing)
    const mo = new MutationObserver(postHeight);
    mo.observe(document.body, { childList: true, subtree: true, attributes: true });
    // Re-measure after images load
    window.addEventListener("load", postHeight);
    // Poll briefly on mount to catch late renders
    const interval = setInterval(postHeight, 200);
    setTimeout(() => clearInterval(interval), 5000);
    postHeight();
    return () => {
      ro.disconnect();
      mo.disconnect();
      window.removeEventListener("load", postHeight);
      clearInterval(interval);
    };
  }, []);

  return (
    <div
      style={{
        minHeight: "100vh",
        background: "#FFFFFF",
        fontFamily: "'Cosmica', 'Inter', system-ui, sans-serif",
        color: "#09090B",
      }}
    >
      {/* Cosmica faces come from fonts.css */}
      <style>{`
        .trends-iframe-card {
          background: #FFFFFF;
          border-radius: 16px;
          overflow: hidden;
          border: 1px solid #E5E7EB;
          transition: box-shadow 0.3s ease;
          display: flex;
          flex-direction: column;
          isolation: isolate;
        }
        .trends-iframe-card:hover {
          box-shadow: 0 20px 40px rgba(0,0,0,0.08);
        }
        .trends-iframe-card .card-image {
          position: relative;
          aspect-ratio: 16/9;
          overflow: hidden;
          background: #F3F4F6;
        }
        .trends-iframe-card .card-image img {
          width: 100%;
          height: 100%;
          object-fit: cover;
          transition: transform 0.5s ease;
        }
        .trends-iframe-card:hover .card-image img {
          transform: scale(1.05);
        }
        .trends-iframe-card .card-video {
          position: absolute;
          inset: 0;
          width: 100%;
          height: 100%;
          object-fit: cover;
          opacity: 0;
          pointer-events: none;
          transition: opacity 0.3s ease;
        }
        .trends-iframe-card .card-video-playing {
          opacity: 1;
        }
        .trends-iframe-card .card-overlay {
          position: absolute;
          inset: 0;
          background: rgba(0,0,0,0);
          backdrop-filter: blur(0px);
          display: flex;
          align-items: center;
          justify-content: center;
          transition: background 0.3s ease, backdrop-filter 0.3s ease;
          cursor: pointer;
          border: none;
          width: 100%;
          z-index: 1;
        }
        .trends-iframe-card:hover .card-overlay {
          background: rgba(0,0,0,0.5);
          backdrop-filter: blur(8px);
        }
        .trends-iframe-card .overlay-btn {
          opacity: 0;
          transform: translateY(8px);
          transition: opacity 0.3s ease, transform 0.3s ease;
          background: #FFFFFF;
          color: #09090B;
          border: none;
          padding: 10px 24px;
          border-radius: 999px;
          font-size: 14px;
          font-weight: 600;
          font-family: 'Cosmica', 'Inter', system-ui, sans-serif;
          cursor: pointer;
          display: flex;
          align-items: center;
          gap: 8px;
        }
        .trends-iframe-card:hover .overlay-btn {
          opacity: 1;
          transform: translateY(0);
        }
        .trends-iframe-card .card-play-preview {
          position: absolute;
          left: 12px;
          bottom: 12px;
          z-index: 2;
          border: 1px solid #E5E7EB;
          border-radius: 999px;
          padding: 8px 14px;
          background: rgba(255,255,255,0.94);
          color: #09090B;
          font: 600 13px 'Cosmica', 'Inter', system-ui, sans-serif;
          cursor: pointer;
        }
        .trends-iframe-card .card-info {
          padding: 16px 20px;
          flex: 1;
          display: flex;
          flex-direction: column;
          gap: 6px;
        }
        .trends-iframe-card .card-title {
          font-size: 15px;
          font-weight: 600;
          color: #09090B;
          margin: 0;
          line-height: 1.4;
        }
        .trends-iframe-card .card-creator {
          font-size: 12px;
          color: #6B7280;
          line-height: 1.4;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
          margin: 0;
        }
        .trends-iframe-card .card-prompt {
          font-size: 13px;
          color: #6B7280;
          line-height: 1.5;
          display: -webkit-box;
          -webkit-line-clamp: 2;
          -webkit-box-orient: vertical;
          overflow: hidden;
          margin: 0;
        }
        @keyframes spin { to { transform: rotate(360deg); } }
      `}</style>

      {/* Responsive overrides (scoped to this page, avoids tailwind ownership of inline styles) */}
      <style>{`
        .trends-iframe-header { padding: 32px 16px 16px; }
        .trends-iframe-title { font-size: 28px; }
        .trends-iframe-subtitle { font-size: 15px; }
        .trends-iframe-content { padding: 20px 16px 48px; }
        .trends-iframe-grid { grid-template-columns: 1fr; }
        @media (min-width: 640px) {
          .trends-iframe-header { padding: 48px 24px 24px; }
          .trends-iframe-title { font-size: 40px; }
          .trends-iframe-subtitle { font-size: 18px; }
          .trends-iframe-content { padding: 32px 24px 64px; }
          .trends-iframe-grid { grid-template-columns: repeat(auto-fill, minmax(340px, 1fr)); }
        }
      `}</style>

      {/* Header */}
      <div
        className="trends-iframe-header"
        style={{
          maxWidth: 1280,
          margin: "0 auto",
          textAlign: "center",
        }}
      >
        <p
          style={{
            fontSize: 12,
            fontWeight: 600,
            textTransform: "uppercase",
            letterSpacing: "0.1em",
            color: "#9CA3AF",
            marginBottom: 12,
          }}
        >
          Prompt-Based Gallery
        </p>
        <h1
          className="trends-iframe-title"
          style={{
            fontWeight: 700,
            color: "#09090B",
            margin: "0 0 12px",
            lineHeight: 1.2,
            letterSpacing: "-0.02em",
          }}
        >
          Trending Designs
        </h1>
        <p
          className="trends-iframe-subtitle"
          style={{
            color: "#6B7280",
            maxWidth: 600,
            margin: "0 auto",
            lineHeight: 1.6,
          }}
        >
          Copy the prompt, get the result. Explore AI-generated designs created by the community.
        </p>
      </div>

      {/* Content */}
      <div
        className="trends-iframe-content"
        style={{
          maxWidth: 1280,
          margin: "0 auto",
        }}
      >
        {loading ? (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              padding: "80px 0",
            }}
          >
            <div
              style={{
                width: 32,
                height: 32,
                border: "3px solid #E5E7EB",
                borderTopColor: "#09090B",
                borderRadius: "50%",
                animation: "spin 0.8s linear infinite",
              }}
            />
          </div>
        ) : (
          <TrendsIframeGallery items={items} />
        )}
      </div>
    </div>
  );
}
