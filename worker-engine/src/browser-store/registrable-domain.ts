import { instanceDefaults } from "@/shared/instance-defaults.ts";

/**
 * The "site" a cookie or URL belongs to: its registrable domain (eTLD+1), the
 * unit browser logins are grouped, shared and forgotten by.
 *
 * Limitation: the repository ships no Public Suffix List and this module adds
 * no dependency, so it knows the common multi-label public suffixes below
 * (country second levels and the hosting platforms whose subdomains belong to
 * different people). A suffix missing here groups one level too high — e.g.
 * two tenants of an unlisted hosting platform share one "site". The cost of
 * that is a coarser login group, never a cross-site cookie: the browser itself
 * applies the real PSL when it sets cookies. Where the fallback may have named
 * a public suffix as the site (an unlisted country second level such as
 * `bbc.co.xx` → `co.xx`), `isUnclearSiteHost` says so, and a login for it is
 * neither saved nor shared.
 */

/** Country second-level public suffixes. */
const COUNTRY_SECOND_LEVELS = `
  co.uk org.uk ac.uk gov.uk me.uk ltd.uk plc.uk net.uk sch.uk nhs.uk police.uk com.au net.au org.au edu.au
  gov.au asn.au id.au co.nz org.nz net.nz govt.nz ac.nz school.nz geek.nz co.jp ne.jp or.jp ac.jp go.jp gr.jp
  ad.jp ed.jp lg.jp co.kr or.kr ne.kr go.kr ac.kr re.kr com.br net.br org.br gov.br edu.br art.br blog.br
  com.cn net.cn org.cn gov.cn edu.cn ac.cn com.hk org.hk net.hk edu.hk gov.hk com.tw org.tw net.tw edu.tw
  gov.tw com.sg edu.sg gov.sg org.sg net.sg co.in net.in org.in firm.in gen.in ind.in ac.in gov.in edu.in
  co.za org.za gov.za ac.za net.za web.za com.mx org.mx gob.mx net.mx edu.mx com.ar org.ar gob.ar net.ar
  com.tr org.tr net.tr gov.tr edu.tr com.ua org.ua net.ua gov.ua in.ua co.il org.il ac.il gov.il net.il co.id
  or.id ac.id go.id web.id com.my org.my net.my gov.my edu.my com.ph org.ph net.ph gov.ph com.vn net.vn
  org.vn gov.vn com.pk org.pk net.pk gov.pk com.ng org.ng gov.ng com.eg org.eg gov.eg com.sa org.sa gov.sa
  com.pl net.pl org.pl co.th ac.th in.th go.th or.th com.co org.co net.co gov.co com.pe org.pe gob.pe com.ve
  co.ve com.ec com.uy com.py com.bo com.do com.gt com.sv com.pa com.ni co.cr co.ke co.tz co.ug co.zw co.zm
  co.bw com.np com.bd com.lk com.kh com.mm com.cy com.mt com.gr co.at or.at co.hu
`;

/** Hosting platforms that hand out subdomains to different people. */
const HOSTING_PLATFORMS = `
  github.io gitlab.io vercel.app netlify.app herokuapp.com pages.dev workers.dev web.app firebaseapp.com
  appspot.com blogspot.com azurewebsites.net cloudfront.net s3.amazonaws.com fly.dev onrender.com glitch.me
  repl.co replit.app ngrok.io ngrok-free.app trycloudflare.com deno.dev surge.sh now.sh
  wixsite.com myshopify.com webflow.io framer.app bubbleapps.io carrd.co notion.site
`;

/**
 * Public suffixes with more than one label. Single-label TLDs are implied. This instance's own sites
 * base domain hands out `<slug>.` subdomains to different people too (`instance-defaults.ts`).
 */
const MULTI_LABEL_PUBLIC_SUFFIXES: ReadonlySet<string> = new Set(
  `${COUNTRY_SECOND_LEVELS} ${HOSTING_PLATFORMS} ${instanceDefaults.sitesBaseDomain}`
    .split(/\s+/)
    .filter((suffix) => suffix.includes(".")),
);

const IPV4_RE = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const LABEL_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * A cookie domain or host normalized to ASCII lowercase without a leading or
 * trailing dot, or null when it is not a plausible host name (empty, bad
 * labels, IPv6). Numeric IPv4 forms come back dotted as a browser reads them:
 * `2130706433` → `127.0.0.1`, and a short form such as `1.2.3` → `1.2.0.3`.
 * Every caller of `registrableSiteOf` passes a host normalized here.
 */
export function normalizeHost(raw: string): string | null {
  const trimmed = raw.trim().replace(/^\./, "").replace(/\.$/, "").toLowerCase();
  // Anything that would make `URL` read a port, path, userinfo or query is not a host.
  if (!trimmed || trimmed.length > 253 || /[\s/:@?#\\%[\]]/.test(trimmed)) return null;
  let host: string;
  try {
    // Encodes an internationalized name to its ASCII (punycode) form.
    host = new URL(`http://${trimmed}/`).hostname;
  } catch {
    return null;
  }
  if (IPV4_RE.test(host)) return host;
  const labels = host.split(".");
  if (!labels.every((label) => LABEL_RE.test(label))) return null;
  return host;
}

/** Whether `host` (normalized) is itself a public suffix: no one can own it. */
function isPublicSuffix(host: string): boolean {
  if (IPV4_RE.test(host)) return false;
  return !host.includes(".") || MULTI_LABEL_PUBLIC_SUFFIXES.has(host);
}

/**
 * The registrable domain of a normalized host (`normalizeHost`), and whether the last-two-labels
 * fallback decided it (no listed suffix matched). Null for a public suffix
 * alone (`co.uk`, `com`) or a single-label host (`localhost`).
 */
export function registrableSiteOf(host: string): { site: string; fallback: boolean } | null {
  if (IPV4_RE.test(host)) return { site: host, fallback: false };
  if (isPublicSuffix(host)) return null;
  const labels = host.split(".");
  for (let i = 1; i < labels.length - 1; i++) {
    const suffix = labels.slice(i).join(".");
    if (MULTI_LABEL_PUBLIC_SUFFIXES.has(suffix)) return { site: labels.slice(i - 1).join("."), fallback: false };
  }
  return { site: labels.slice(-2).join("."), fallback: true };
}

/**
 * The registrable domain of a normalized host: `www.bbc.co.uk` → `bbc.co.uk`,
 * `the-internet.herokuapp.com` → itself, an IPv4 address → itself. Null for a
 * public suffix alone (`co.uk`, `com`) or a single-label host (`localhost`).
 */
export function registrableDomain(host: string): string | null {
  return registrableSiteOf(host)?.site ?? null;
}

/** Second-level labels that are public suffixes under many country TLDs (`co.xx`, `com.xx`, `gov.xx`). */
const SUFFIX_LIKE_SECOND_LEVELS: ReadonlySet<string> = new Set(
  "com net org gov edu mil int biz info nom sch ltd plc gob gouv govt mobi firm gen ind web nic".split(" "),
);

/**
 * Whether the site of `host` cannot be told: the fallback decided it for a
 * host of three or more labels under a country TLD whose second level looks
 * like a public suffix this list lacks (`shop.bbc.co.xx` would make `co.xx`
 * the site, shared by everyone under it). Such a site's login is not saved or shared.
 */
export function isUnclearSiteHost(host: string): boolean {
  const normalized = normalizeHost(host);
  if (!normalized || IPV4_RE.test(normalized)) return false;
  const labels = normalized.split(".");
  if (labels.length < 3 || !registrableSiteOf(normalized)?.fallback) return false;
  const tld = labels[labels.length - 1] ?? "";
  const second = labels[labels.length - 2] ?? "";
  return /^[a-z]{2}$/.test(tld) && (second.length <= 2 || SUFFIX_LIKE_SECOND_LEVELS.has(second));
}

/**
 * Whether a host sits more than one label below a site the fallback rule
 * decided (`x.up.railway.app` under `railway.app`); a leading `www.` doesn't count.
 */
function deepUnderFallbackSite(host: string): boolean {
  const normalized = normalizeHost(host)?.replace(/^www\./, "");
  if (!normalized || IPV4_RE.test(normalized)) return false;
  return normalized.split(".").length >= 3 && registrableSiteOf(normalized)?.fallback === true;
}

/**
 * Whether any of a login's hosts (its site and each cookie's domain) is an
 * unclear site. With `sharing`, a login is also unclear when the fallback
 * decided its site and none of its cookies is set on that site itself: on a
 * hosting platform this list lacks (`x.up.railway.app`), browsers refuse
 * cookies on the platform's parent, so a real site shows cookies on itself
 * (`.github.com`) and a platform tenant never does.
 */
export function loginSiteUnclear(
  site: string,
  cookies: ReadonlyArray<{ domain: string }>,
  options: { sharing?: boolean } = {},
): boolean {
  if (isUnclearSiteHost(site) || cookies.some((cookie) => isUnclearSiteHost(cookie.domain))) return true;
  const normalizedSite = normalizeHost(site);
  if (options.sharing !== true || !normalizedSite || registrableSiteOf(normalizedSite)?.fallback !== true) return false;
  const onSiteItself = cookies.some((cookie) => normalizeHost(cookie.domain) === normalizedSite);
  return !onSiteItself && cookies.some((cookie) => deepUnderFallbackSite(cookie.domain));
}

/**
 * Whether a host or cookie domain is `site` or one of its subdomains, read the
 * way a browser reads them: case-insensitive, a leading dot (a domain cookie)
 * or a trailing dot (a fully qualified name) aside. `notexample.com` is not
 * under `example.com`. The browser host's `cookieInSite` follows the same table.
 */
export function hostBelongsToSite(hostOrDomain: string, site: string): boolean {
  const bare = (value: string) => value.trim().replace(/^\./, "").replace(/\.$/, "").toLowerCase();
  const host = bare(hostOrDomain);
  const target = bare(site);
  if (!host || !target) return false;
  return host === target || host.endsWith(`.${target}`);
}
