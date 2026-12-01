import { useCallback, useEffect, useState } from "react";
import { useDirectLoginProviders } from "@/lib/internal-admission";
import {
  canStartNativeSocialLogin,
  listenForNativeSocialLogin,
  reportNativeSocialLoginFailure,
  startNativeSocialLogin,
} from "@/lib/native-social-login";
import { isNativeShell } from "@/lib/runtime-platform";
import { socialLoginFailureMessage } from "@/lib/social-login-notice";
import type { SocialProviderId } from "@/lib/social-login-start";

export function useNativeSocialLogin(returnTo: string): {
  available: boolean;
  providers: readonly SocialProviderId[];
  notice: string | null;
  informational: boolean;
  onStart: (provider: SocialProviderId) => Promise<void>;
} {
  const capable = isNativeShell() && canStartNativeSocialLogin();
  const providers = useDirectLoginProviders(capable);
  const [notice, setNotice] = useState<string | null>(null);
  const [informational, setInformational] = useState(false);
  const [listenerReady, setListenerReady] = useState(false);

  useEffect(() => {
    setListenerReady(false);
    if (!capable) return;
    let active = true;
    let remove: (() => Promise<void>) | undefined;
    void listenForNativeSocialLogin(returnTo, (reason) => {
      if (active) {
        setNotice(socialLoginFailureMessage(reason));
        setInformational(reason === "check_email");
      }
    })
      .then((next) => {
        if (active) {
          remove = next;
          setListenerReady(true);
        } else void next();
      })
      .catch(() => {
        reportNativeSocialLoginFailure("listener_setup");
        if (active) setNotice(socialLoginFailureMessage("provider_error"));
      });
    return () => {
      active = false;
      if (remove) void remove();
    };
  }, [capable, returnTo]);

  const onStart = useCallback(
    async (provider: SocialProviderId) => {
      setNotice(null);
      setInformational(false);
      try {
        await startNativeSocialLogin(provider, returnTo);
      } catch {
        reportNativeSocialLoginFailure("native_start");
        setNotice(socialLoginFailureMessage("provider_error"));
      }
    },
    [returnTo],
  );

  return { available: capable && listenerReady, providers: providers ?? [], notice, informational, onStart };
}
