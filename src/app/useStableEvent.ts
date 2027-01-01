import { useCallback, useLayoutEffect, useRef } from 'react';

/** Keep subscriptions stable while invoking the latest committed render's handler. */
export function useStableEvent<Args extends unknown[], Result>(handler: (...args: Args) => Result) {
  const current = useRef(handler);
  useLayoutEffect(() => {
    current.current = handler;
  });
  return useCallback((...args: Args) => current.current(...args), []);
}
