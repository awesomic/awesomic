/**
 * Preview arrow-key relay (PR #469). When slide navigation is active, the
 * sandboxed preview iframe relays Left/Right arrow presses up to the parent so
 * the deck can change slides — unless the user is typing in a field.
 *
 * Extracted from `HtmlPreview.tsx` / `AgentV2Page.tsx` so the HTML transform and
 * the parent-side key guard are unit-testable without those components
 * (AGENTS.md § Large-file rule).
 */

import { PREVIEW_LINKED_IMAGE_ATTRIBUTE } from "./preview-constants";
import { PREVIEW_DOCUMENT_MESSAGE } from "./preview-document-width";
import {
  PREVIEW_EDIT_APPLY_MESSAGE,
  PREVIEW_EDIT_DESKTOP_MEDIA_QUERY,
  PREVIEW_EDIT_DESKTOP_MIN_WIDTH,
  PREVIEW_EDIT_GETSTYLES_MESSAGE,
  PREVIEW_EDIT_MOBILE_MAX_WIDTH,
  PREVIEW_EDIT_PING_MESSAGE,
  PREVIEW_EDIT_QUERY_PROPERTIES,
  PREVIEW_EDIT_READY_MESSAGE,
  PREVIEW_EDIT_STYLES_MESSAGE,
} from "./preview-edit-protocol";
import { PREVIEW_LINK_RELAY_SCRIPT } from "./preview-link-relay";

export const PREVIEW_ARROW_MESSAGE_TYPE = "somic:preview-arrow-key";

const RELAY_SCRIPT = `<script>(function(){if(window.__somicPreviewArrowRelay)return;window.__somicPreviewArrowRelay=true;document.addEventListener("keydown",function(event){if(event.defaultPrevented||event.altKey||event.ctrlKey||event.metaKey)return;var target=event.target;var tag=target&&target.tagName;var editable=target&&(target.isContentEditable||tag==="INPUT"||tag==="TEXTAREA"||tag==="SELECT");if(editable)return;if(event.key!=="ArrowLeft"&&event.key!=="ArrowRight")return;event.preventDefault();window.parent.postMessage({type:${JSON.stringify(PREVIEW_ARROW_MESSAGE_TYPE)},key:event.key},"*");},true);}());</script>`;

const LINKED_IMAGE_LOADING_STYLE = `<style>img[${PREVIEW_LINKED_IMAGE_ATTRIBUTE}]{visibility:hidden!important}</style>`;
const LINKED_IMAGE_LOADING_SCRIPT = `<script>(function(){var attr=${JSON.stringify(
  PREVIEW_LINKED_IMAGE_ATTRIBUTE,
)};var images=document.querySelectorAll("img["+attr+"]");for(var i=0;i<images.length;i++){(function(image){function done(){image.removeAttribute(attr);image.removeAttribute("aria-busy");}if(image.complete){done();return;}image.addEventListener("load",done,{once:true});image.addEventListener("error",done,{once:true});}(images[i]));}}());</script>`;

// Lets the parent scroll this (cross-origin, sandboxed) preview when an overlay
// covers the iframe and intercepts the wheel — e.g. comment mode. The parent
// relays wheel deltas via postMessage and this scrolls the document.
const SCROLL_RELAY_SCRIPT = `<script>(function(){if(window.__somicPreviewScrollRelay)return;window.__somicPreviewScrollRelay=true;window.addEventListener("message",function(event){var data=event.data;if(!data||data.type!=="somic:preview-scroll")return;window.scrollBy({left:data.deltaX||0,top:data.deltaY||0,behavior:"instant"});});}());</script>`;

// Lets the parent scroll this preview to an absolute position — used to bring a
// comment's pin into view when its thread is opened from the Comments panel.
const SCROLL_TO_SCRIPT = `<script>(function(){if(window.__somicPreviewScrollTo)return;window.__somicPreviewScrollTo=true;window.addEventListener("message",function(event){var data=event.data;if(!data||data.type!=="somic:preview-scroll-to")return;window.scrollTo({left:data.left||0,top:data.top||0,behavior:data.behavior||"smooth"});});}());</script>`;

// Reports this preview's live scroll position + content size back up to the
// parent. The iframe is opaque cross-origin, so the parent can't read scrollTop
// directly — without this report, comment pins stick to the viewport and drift
// into the wrong section as the document scrolls. Posts directly on each
// scroll/resize event (the browser already coalesces scroll dispatch to ~frame
// rate) plus on content-size change (ResizeObserver) and once on load. Avoids
// requestAnimationFrame so it still reports in a backgrounded/throttled tab.
const SCROLL_REPORT_SCRIPT = `<script>(function(){if(window.__somicPreviewScrollReport)return;window.__somicPreviewScrollReport=true;function post(){var d=document.documentElement,b=document.body;window.parent.postMessage({type:"somic:preview-scrolled",scrollTop:window.scrollY||d.scrollTop||0,scrollLeft:window.scrollX||d.scrollLeft||0,scrollWidth:Math.max(d.scrollWidth,b?b.scrollWidth:0),scrollHeight:Math.max(d.scrollHeight,b?b.scrollHeight:0),clientWidth:d.clientWidth||window.innerWidth,clientHeight:d.clientHeight||window.innerHeight},"*");}window.addEventListener("scroll",post,{passive:true});window.addEventListener("resize",post);if(window.ResizeObserver){try{new ResizeObserver(post).observe(document.documentElement);}catch(e){}}post();}());</script>`;

// Document width report: the page's declared viewport (`<meta name=viewport>`)
// and where its <body> ends (right and bottom). The parent uses it to show a page narrower than the
// Desktop render width (a phone screen) at its own size instead of shrinking
// the whole render width into the panel. Same cadence as the scroll report.
// `documentToken` ties each report to the document that sent it, so a late
// report from the previous page, still in the same iframe, is ignored.
function documentReportScript(documentToken: string | null): string {
  return `<script>(function(){if(window.__somicPreviewDocumentReport)return;window.__somicPreviewDocumentReport=true;function post(){var d=document.documentElement,b=document.body,m=document.querySelector('meta[name="viewport" i]'),extent=0,bottom=0;if(b){var r=b.getBoundingClientRect(),cs=window.getComputedStyle(b);extent=r.left+b.scrollWidth+(parseFloat(cs.marginRight)||0);bottom=r.top+(window.scrollY||d.scrollTop||0)+b.scrollHeight+(parseFloat(cs.marginBottom)||0);}window.parent.postMessage({type:${JSON.stringify(
    PREVIEW_DOCUMENT_MESSAGE,
  )},viewportMeta:m?m.getAttribute("content"):null,bodyExtent:extent,bodyBottom:bottom,clientWidth:d.clientWidth||window.innerWidth,clientHeight:d.clientHeight||window.innerHeight,nonce:${JSON.stringify(
    documentToken,
  )}},"*");}window.addEventListener("resize",post);window.addEventListener("load",post);if(window.ResizeObserver){try{var ro=new ResizeObserver(post);ro.observe(document.documentElement);if(document.body)ro.observe(document.body);}catch(e){}}post();}());</script>`;
}

// Element anchoring for comment pins. The parent can't read this opaque
// cross-origin DOM, so all element work happens here. On a hit-test request
// (relayed from a comment-mode click) we map the point to a stable nth-of-type
// selector + the click's intra-element offset. On a track request we hold the
// visible comments' selectors and report each element's live document-space
// rect on every scroll/resize — so a pin tracks its element through reflow.
const ANCHOR_SCRIPT = `<script>(function(){if(window.__somicPreviewAnchors)return;window.__somicPreviewAnchors=true;var tracked=[];function sel(el){if(!el||el.nodeType!==1)return null;var parts=[];while(el&&el.nodeType===1&&el!==document.documentElement){var tag=el.tagName.toLowerCase();var p=el.parentNode;if(!p){parts.unshift(tag);break;}var idx=1,sibs=p.children;for(var i=0;i<sibs.length;i++){if(sibs[i]===el)break;if(sibs[i].tagName===el.tagName)idx++;}parts.unshift(tag+":nth-of-type("+idx+")");el=p;}return parts.length?parts.join(">"):null;}function report(){if(!tracked.length)return;var sx=window.scrollX||document.documentElement.scrollLeft||0;var sy=window.scrollY||document.documentElement.scrollTop||0;var out=tracked.map(function(a){var el;try{el=document.querySelector(a.selector);}catch(e){el=null;}if(!el)return{id:a.id,found:false,left:0,top:0,width:0,height:0};var r=el.getBoundingClientRect();return{id:a.id,found:true,left:r.left+sx,top:r.top+sy,width:r.width,height:r.height};});window.parent.postMessage({type:"somic:preview-anchors",anchors:out},"*");}window.addEventListener("message",function(e){var d=e.data;if(!d)return;if(d.type==="somic:preview-hittest"){var el=document.elementFromPoint(d.x,d.y);if(!el)return;var s=sel(el);if(!s)return;var r=el.getBoundingClientRect();var ox=r.width>0?(d.x-r.left)/r.width:0;var oy=r.height>0?(d.y-r.top)/r.height:0;var hsx=window.scrollX||document.documentElement.scrollLeft||0;var hsy=window.scrollY||document.documentElement.scrollTop||0;window.parent.postMessage({type:"somic:preview-hit",requestId:d.requestId,selector:s,offsetX:ox,offsetY:oy,tag:el.tagName.toLowerCase(),left:r.left+hsx,top:r.top+hsy,width:r.width,height:r.height},"*");}else if(d.type==="somic:preview-track"){tracked=Array.isArray(d.anchors)?d.anchors:[];report();}});window.addEventListener("scroll",report,{passive:true});window.addEventListener("resize",report);if(window.ResizeObserver){try{new ResizeObserver(report).observe(document.documentElement);}catch(e){}}}());</script>`;

// Visual-editor runtime (§52). The parent can't read or mutate this opaque
// cross-origin DOM, so the editor's read-on-select and live-apply happen here.
// On `edit-getstyles` we resolve the parent's selector and report the element's
// tag/text + the foundation computed/inline styles. On `edit-apply` we either
// replace the element's text (preserving nested markup — never blow away <br>,
// <span>, icons) or upsert a viewport-media-scoped rule into a live <style> so a
// desktop edit can't silently break mobile (spike §52.3-ter). The media scope +
// kebab encoding mirror `preview-edit-patch.ts` so the live preview matches the
// persisted source after reload. Message types + property list + breakpoints are
// interpolated from the named protocol contracts (one source, no drift).
// The runtime announces itself with `edit-ready` (on install, on a parent ping,
// and when the page crosses the scope breakpoint) carrying the scope and nonce
// of the document that emitted it. An unsupported computed property reports ""
// so one missing value never voids the whole reply.
function editScript(documentNonce: string | null): string {
  return `<script>(function(){if(window.__somicPreviewEdit)return;window.__somicPreviewEdit=true;var QP=${JSON.stringify(
    PREVIEW_EDIT_QUERY_PROPERTIES,
  )};var MQ=${JSON.stringify(PREVIEW_EDIT_DESKTOP_MEDIA_QUERY)};function ready(){var desk=false;try{desk=window.matchMedia(MQ).matches;}catch(err){desk=window.innerWidth>=${PREVIEW_EDIT_DESKTOP_MIN_WIDTH};}window.parent.postMessage({type:${JSON.stringify(
    PREVIEW_EDIT_READY_MESSAGE,
  )},scope:desk?"desktop":"mobile",nonce:${JSON.stringify(documentNonce)}},"*");}var live={};function kebab(p){return p.replace(/[A-Z]/g,function(c){return "-"+c.toLowerCase();});}function media(v){return v==="desktop"?"@media (min-width: ${PREVIEW_EDIT_DESKTOP_MIN_WIDTH}px)":"@media (max-width: ${PREVIEW_EDIT_MOBILE_MAX_WIDTH}px)";}function renderLive(){var css="";for(var k in live){var r=live[k];var body="";for(var p in r.decls){body+=kebab(p)+": "+r.decls[p]+"; ";}css+=media(r.viewport)+" { "+r.selector+" { "+body+"} }\\n";}var s=document.getElementById("somic-live-edits");if(!s){s=document.createElement("style");s.id="somic-live-edits";document.head.appendChild(s);}s.textContent=css;}function setText(el,value){var nodes=[];for(var i=0;i<el.childNodes.length;i++){if(el.childNodes[i].nodeType===3)nodes.push(el.childNodes[i]);}if(nodes.length===0){el.appendChild(document.createTextNode(value));return;}nodes[0].nodeValue=value;for(var j=1;j<nodes.length;j++){nodes[j].nodeValue="";}}window.addEventListener("message",function(e){var d=e.data;if(!d)return;if(d.type===${JSON.stringify(
    PREVIEW_EDIT_PING_MESSAGE,
  )}){ready();return;}if(d.type===${JSON.stringify(PREVIEW_EDIT_GETSTYLES_MESSAGE)}){if(typeof d.selector!=="string")return;var el;try{el=document.querySelector(d.selector);}catch(err){el=null;}if(!el)return;var cs=window.getComputedStyle(el);var computed={};for(var i=0;i<QP.length;i++){computed[QP[i]]=cs[QP[i]]||"";}var tnodes=[];for(var t=0;t<el.childNodes.length;t++){if(el.childNodes[t].nodeType===3)tnodes.push(el.childNodes[t]);}var editableText=tnodes.length===1?tnodes[0].nodeValue:null;var imageSrc=el.tagName==="IMG"?(el.getAttribute("src")||""):null;window.parent.postMessage({type:${JSON.stringify(
    PREVIEW_EDIT_STYLES_MESSAGE,
  )},requestId:d.requestId,selector:d.selector,tag:el.tagName.toLowerCase(),text:el.textContent||"",computed:computed,inlineCss:el.style?el.style.cssText:"",editableText:editableText,imageSrc:imageSrc},"*");}else if(d.type===${JSON.stringify(
    PREVIEW_EDIT_APPLY_MESSAGE,
  )}){if(d.op==="sync"){live={};var st=Array.isArray(d.styles)?d.styles:[];for(var si=0;si<st.length;si++){var se=st[si];if(typeof se.selector!=="string"||typeof se.property!=="string"||typeof se.value!=="string")continue;if(se.viewport!=="desktop"&&se.viewport!=="mobile")continue;var sk=se.viewport+"|"+se.selector;var sr=live[sk]||(live[sk]={selector:se.selector,viewport:se.viewport,decls:{}});sr.decls[se.property]=se.value;}renderLive();var tx=Array.isArray(d.texts)?d.texts:[];for(var ti=0;ti<tx.length;ti++){var td=tx[ti];if(typeof td.selector!=="string"||typeof td.value!=="string")continue;var tn;try{tn=document.querySelector(td.selector);}catch(er){tn=null;}if(tn)setText(tn,td.value);}var im=Array.isArray(d.images)?d.images:[];for(var ii=0;ii<im.length;ii++){var id=im[ii];if(typeof id.selector!=="string"||typeof id.value!=="string")continue;var ie;try{ie=document.querySelector(id.selector);}catch( er){ie=null;}if(ie){ie.setAttribute("src",id.value);ie.removeAttribute("srcset");}}return;}if(typeof d.selector!=="string")return;if(d.op==="set-text"){var te;try{te=document.querySelector(d.selector);}catch(err){te=null;}if(te)setText(te,typeof d.value==="string"?d.value:"");return;}if(d.op==="set-style"){if(typeof d.property!=="string"||typeof d.value!=="string")return;if(d.viewport!=="desktop"&&d.viewport!=="mobile")return;var key=d.viewport+"|"+d.selector;var r=live[key]||(live[key]={selector:d.selector,viewport:d.viewport,decls:{}});r.decls[d.property]=d.value;renderLive();}}});try{var mql=window.matchMedia(MQ);if(mql.addEventListener)mql.addEventListener("change",ready);else if(mql.addListener)mql.addListener(ready);}catch(err){}ready();}());</script>`;
}

/**
 * Inject preview runtime scripts before `</body>` (or append when absent). The
 * scroll relay + scroll report + anchor runtime + edit runtime are always
 * injected (harmless until used); the arrow-key relay is added only when
 * slide/page navigation is active. `documentToken` goes into document-width and
 * edit-ready reports; the iframe carries the same token as `data-preview-document`.
 */
export function withPreviewRuntime(html: string, relayArrowKeys: boolean, documentToken: string | null = null): string {
  const scripts = `${LINKED_IMAGE_LOADING_SCRIPT}${PREVIEW_LINK_RELAY_SCRIPT}${SCROLL_RELAY_SCRIPT}${SCROLL_TO_SCRIPT}${SCROLL_REPORT_SCRIPT}${documentReportScript(documentToken)}${ANCHOR_SCRIPT}${editScript(documentToken)}${relayArrowKeys ? RELAY_SCRIPT : ""}`;
  const withLoadingStyle = /<head(\s[^>]*)?>/i.test(html)
    ? html.replace(/<head(\s[^>]*)?>/i, (match) => `${match}${LINKED_IMAGE_LOADING_STYLE}`)
    : /<body(\s[^>]*)?>/i.test(html)
      ? html.replace(/<body(\s[^>]*)?>/i, (match) => `${LINKED_IMAGE_LOADING_STYLE}${match}`)
      : `${html}${LINKED_IMAGE_LOADING_STYLE}`;
  if (/<\/body>/i.test(withLoadingStyle)) {
    return withLoadingStyle.replace(/<\/body>/i, `${scripts}</body>`);
  }
  return `${withLoadingStyle}${scripts}`;
}

export function isPreviewArrowMessage(value: unknown): value is typeof PREVIEW_ARROW_MESSAGE_TYPE {
  return value === PREVIEW_ARROW_MESSAGE_TYPE;
}

/** Parent-side guard: true when a relayed arrow key should be ignored (modifier
 *  held, default prevented, or focus is in an editable field). */
export function shouldIgnorePreviewArrowKey(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return true;
  const target = event.target;
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.isContentEditable ||
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT"
  );
}
