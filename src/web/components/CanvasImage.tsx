import { useEffect, useRef, useState } from "react";
import type { ItemRevision } from "../../shared/types.js";
import { canvasImageUrl } from "../../shared/previews.js";

interface Props {
  revision: ItemRevision;
  title: string;
  width: number;
  height: number;
  zoom: number;
}

export function CanvasImage({ revision, title, width, height, zoom }: Props) {
  const ref = useRef<HTMLImageElement>(null);
  const [visible, setVisible] = useState(false);
  const [src, setSrc] = useState<string>();
  const target = canvasImageUrl(revision, width, height, zoom * window.devicePixelRatio);

  useEffect(() => {
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting));
    const image = ref.current;
    if (image) observer.observe(image);
    return () => {
      observer.disconnect();
      // Removing an img from the DOM alone can leave a large download queue running.
      image?.removeAttribute("src");
    };
  }, []);

  // Let initial fit and pinch gestures settle. The browser keeps the previous
  // image painted while its replacement loads. Never downgrade a loaded original.
  useEffect(() => {
    if (!visible) {
      if (!ref.current?.complete) setSrc(undefined);
      return;
    }
    if (src === target || src === revision.assetUrl) return;
    const timer = window.setTimeout(() => setSrc(target), 120);
    return () => window.clearTimeout(timer);
  }, [visible, target, src, revision.assetUrl]);

  return (
    <img
      ref={ref}
      src={src}
      alt={title}
      draggable={false}
      decoding="async"
      fetchPriority={src === revision.assetUrl ? "high" : "auto"}
      style={{ visibility: src ? "visible" : "hidden" }}
      onError={() => setSrc(revision.assetUrl)}
    />
  );
}
