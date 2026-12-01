import type { ReactNode, SyntheticEvent } from "react";
import { secureFaviconUrl } from "../../lib/url-metadata";

function revealLoadedFavicon(event: SyntheticEvent<HTMLImageElement>): void {
  event.currentTarget.hidden = false;
}

function hideBrokenFavicon(event: SyntheticEvent<HTMLImageElement>): void {
  event.currentTarget.hidden = true;
}

export function FaviconLink({ href, children }: { href: string; children: ReactNode }) {
  const faviconUrl = secureFaviconUrl(href);
  return (
    <a href={href} target="_blank" rel="noreferrer noopener">
      {faviconUrl ? (
        <img
          key={faviconUrl}
          src={faviconUrl}
          alt=""
          referrerPolicy="no-referrer"
          hidden
          className="mr-1 inline-block size-3 rounded-xs align-[calc(0.36em_-_6px)] opacity-60"
          onLoad={revealLoadedFavicon}
          onError={hideBrokenFavicon}
        />
      ) : null}
      {children}
    </a>
  );
}
