import { useEffect, useState } from "react";

// Automatic search may use an existing browser grant. Opening a shared search never prompts for one.
export function useDeviceLocation(active: boolean) {
  const [location, setLocation] = useState<{ lat: number; lng: number } | null>(null);
  useEffect(() => {
    if (!active || !navigator.permissions || !navigator.geolocation) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let permission: PermissionStatus | undefined;

    function update() {
      clearTimeout(timer);

      if (permission?.state !== "granted") {
        if (!disposed) setLocation(null);

        return;
      }

      timer = setTimeout(
        () =>
          navigator.geolocation.getCurrentPosition(
            (position) => {
              if (!disposed)
                setLocation({ lat: position.coords.latitude, lng: position.coords.longitude });
            },
            () => {
              if (!disposed) setLocation(null);
            },
            { enableHighAccuracy: false, timeout: 5000, maximumAge: 900000 },
          ),
        1500,
      );
    }

    void navigator.permissions.query({ name: "geolocation" }).then(
      (result) => {
        if (disposed) return;
        permission = result;
        permission.addEventListener("change", update);
        update();
      },
      () => {
        if (!disposed) setLocation(null);
      },
    );

    return () => {
      disposed = true;
      clearTimeout(timer);
      permission?.removeEventListener("change", update);
    };
  }, [active]);

  return active ? location : null;
}
