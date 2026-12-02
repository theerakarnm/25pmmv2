import { useEffect, useRef } from "react";

// Each call to the returned function starts a request and gives back a check that turns false once a newer request
// started or the component unmounted, so a late response is dropped instead of written to state.
export function useRequestGuard(): () => () => boolean {
  const latest = useRef(0);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return () => {
    latest.current += 1;
    const mine = latest.current;
    return () => mounted.current && latest.current === mine;
  };
}
