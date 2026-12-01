import { type ReactElement, type ReactNode, useRef } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { useConversationFieldKeyboardActive } from "@/hooks/use-conversation-field-keyboard";
import { useFinePointer } from "@/hooks/use-fine-pointer";
import { useMobileKeyboard } from "@/hooks/use-mobile-keyboard";
import { instanceUiDefaults } from "@/lib/instance-ui-defaults";
import { showSupportMessenger } from "@/lib/support-messenger";
import { useSupportMessengerStore } from "@/stores/support-messenger-store";
import { useKeyboardEdgeGlide } from "./use-keyboard-edge-glide";
import {
  MOBILE_NAV_COMPOSER_RESERVE_CLASS,
  PHONE_COVER_LANDSCAPE_FLOW_GUTTER_CLASS,
  useMobileComposerKeyboardState,
} from "./use-mobile-composer-dock";

/**
 * The bottom edge of the chat, and the one place that knows how a phone shares
 * it. On a desktop it is just the footer strip; on a phone the tab bar owns that
 * edge, so the composer reserves its height — and gives the room straight back
 * when the keyboard takes the edge instead, gliding rather than jumping across
 * that gap. The open-preview notice lives here too: it is the same strip's
 * third line, and a phone has no room for it. While the keyboard belongs to a
 * field inside the transcript (an open question's reply), the composer steps
 * aside entirely, so the keyboard carries one input and one Submit, not two.
 */
export function ChatComposerFooter({
  mobile,
  showPreviewNotice,
  liftOnKeyboard = false,
  children,
}: {
  mobile: boolean;
  showPreviewNotice: boolean;
  /**
   * Phone only: ride on top of the keyboard the way the tablet does. Off by default because the
   * Agent chat's prompt bar already lifts itself, and lifting twice would leave a gap.
   */
  liftOnKeyboard?: boolean;
  children: ReactNode;
}): ReactElement {
  const keyboardOpen = useMobileComposerKeyboardState(mobile);
  const conversationFieldTyping = useConversationFieldKeyboardActive(mobile);
  // Support chat opens once the messenger has booted; until then (or when it is turned off) the help site stands in.
  // With neither (an instance without a help site), the notice has nothing to offer and stays hidden.
  const supportChatReady = useSupportMessengerStore((state) => state.ready);
  const supportUrl = instanceUiDefaults.supportUrl;
  const footerRef = useRef<HTMLElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  useKeyboardEdgeGlide({ enabled: mobile, keyboardOpen, edgeRef: footerRef, glideRef: contentRef });
  // An iPad's keyboard (in a Safari tab) slides over the page without resizing it. The
  // footer grows by what the keyboard covers, so the composer rides on top of it and the
  // conversation above shrinks to fit rather than hiding behind the keyboard.
  const finePointer = useFinePointer();
  // A phone that opts in (the talent chat has no prompt bar of its own) gets the same lift.
  const { overlap: keyboardOverlap } = useMobileKeyboard(mobile ? liftOnKeyboard : !finePointer);
  // The inline padding replaces the class one, so it carries the same resting padding: on a phone
  // the tab bar's reserve (`pb-20`) stays until the keyboard itself takes the edge, because Safari's
  // toolbar reports overlap with the keyboard closed and the tab bar rises by that same amount.
  const restingPadding = mobile && !keyboardOpen ? "5rem" : "var(--spacing) * 2";
  return (
    <footer
      ref={footerRef}
      hidden={conversationFieldTyping || undefined}
      inert={conversationFieldTyping || undefined}
      style={keyboardOverlap > 0 ? { paddingBottom: `calc(${keyboardOverlap}px + ${restingPadding})` } : undefined}
      className={cn(
        // On a phone the composer keeps the tab bar's 0.75rem side gutters, so
        // the two line up edge to edge as they do on Recents; the Duo's cover
        // screen held sideways insets both to the 1.5rem page gutter, keyboard
        // open or not, like the floating new-chat composer.
        "shrink-0 px-3 pt-2 pb-2 not-phone:pb-4",
        mobile && PHONE_COVER_LANDSCAPE_FLOW_GUTTER_CLASS,
        mobile && !keyboardOpen && MOBILE_NAV_COMPOSER_RESERVE_CLASS,
      )}
    >
      {/* A wide phone's tab bar is a centered column (36rem on an upright iPhone Duo,
          42rem on a Pro Max held sideways); the composer takes the same one. */}
      <div
        ref={contentRef}
        className="mx-auto flex w-full flex-col gap-2 not-phone:max-w-3xl tablet-compact:max-w-2xl phone-wide:max-w-xl phone-landscape-wide:max-w-2xl"
      >
        {children}
        {showPreviewNotice && (supportChatReady || supportUrl) ? (
          <p className="select-none text-center text-xs text-text-muted phone:hidden">
            Awesomic is in open preview - Bugs?{" "}
            {supportChatReady ? (
              <Button
                type="button"
                variant="link"
                onClick={() => showSupportMessenger()}
                className="h-auto rounded-none border-0 p-0 align-baseline text-xs font-normal text-inherit active:scale-100"
              >
                Tell support
              </Button>
            ) : (
              <a
                href={supportUrl ?? undefined}
                target="_blank"
                rel="noreferrer"
                className="cursor-pointer hover:underline"
              >
                Tell support
              </a>
            )}
          </p>
        ) : null}
      </div>
    </footer>
  );
}
