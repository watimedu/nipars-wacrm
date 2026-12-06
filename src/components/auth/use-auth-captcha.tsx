"use client";

import Script from "next/script";
import { useEffect, useRef, useState } from "react";

const siteKey = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;

interface Turnstile {
  render(target: HTMLElement, options: {
    sitekey: string;
    callback: (token: string) => void;
    "expired-callback": () => void;
    "error-callback": () => void;
  }): string;
  remove(widget: string): void;
  reset(widget: string): void;
}

function getTurnstile() {
  return (window as Window & { turnstile?: Turnstile }).turnstile;
}

export function useAuthCaptcha() {
  const element = useRef<HTMLDivElement>(null);
  const widget = useRef<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [token, setToken] = useState<string>();

  useEffect(() => {
    if (!siteKey || !loaded || !element.current) return;
    const turnstile = getTurnstile();
    if (!turnstile) return;
    const id = turnstile.render(element.current, {
      sitekey: siteKey,
      callback: setToken,
      "expired-callback": () => setToken(undefined),
      "error-callback": () => setToken(undefined),
    });
    widget.current = id;
    return () => {
      turnstile.remove(id);
      widget.current = null;
    };
  }, [loaded]);

  return {
    ready: !siteKey || Boolean(token),
    token,
    reset: () => {
      setToken(undefined);
      if (widget.current !== null) getTurnstile()?.reset(widget.current);
    },
    challenge: siteKey ? (
      <>
        <Script src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit" onReady={() => setLoaded(true)} />
        <div ref={element} />
      </>
    ) : null,
  };
}
