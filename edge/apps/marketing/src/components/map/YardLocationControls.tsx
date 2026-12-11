import { memo, useEffect, useRef } from "react";
import { useYardLocation } from "./use-yard-location.ts";
import type { YardLocation } from "./yard-directory.ts";
import { YardLocationFooter } from "./YardLocationFooter.tsx";

type Props = {
  approximateLocation: YardLocation | null;
  onLocation: (location: YardLocation | null) => void;
  requestOnMount: boolean;
};

export default memo(function YardLocationControls(props: Props) {
  return <LocationContent {...props} />;
});

function LocationContent({ approximateLocation, onLocation, requestOnMount }: Props) {
  const state = useYardLocation(approximateLocation);
  const lat = state.location?.lat ?? null;
  const lng = state.location?.lng ?? null;
  const requested = useRef(false);

  useEffect(() => {
    onLocation(lat === null || lng === null ? null : { lat, lng });
  }, [lat, lng, onLocation]);

  useEffect(() => {
    if (requestOnMount && !requested.current) {
      requested.current = true;
      state.requestLocation();
    }
  }, [requestOnMount, state.requestLocation]);

  return <YardLocationFooter {...state} />;
}
