import { memo, useEffect, useRef } from "react";
import { useYardLocation } from "./use-yard-location.ts";
import type { YardLocation } from "./yard-directory.ts";
import { YardLocationFooter } from "./YardLocationFooter.tsx";

type Props = {
  approximateLocation: YardLocation | null;
  onLocation: (location: YardLocation | null) => void;
  onLocating: (locating: boolean) => void;
  /** Each increase asks the browser for the visitor's location once. */
  requestToken: number;
};

export default memo(function YardLocationControls(props: Props) {
  return <LocationContent {...props} />;
});

function LocationContent({ approximateLocation, onLocation, onLocating, requestToken }: Props) {
  const state = useYardLocation(approximateLocation);
  const lat = state.location?.lat ?? null;
  const lng = state.location?.lng ?? null;
  const requested = useRef(0);

  useEffect(() => {
    onLocation(lat === null || lng === null ? null : { lat, lng });
  }, [lat, lng, onLocation]);

  useEffect(() => {
    onLocating(state.locating);
  }, [state.locating, onLocating]);

  useEffect(() => {
    if (requestToken > requested.current) {
      requested.current = requestToken;
      state.requestLocation();
    }
  }, [requestToken, state.requestLocation]);

  return <YardLocationFooter {...state} />;
}
