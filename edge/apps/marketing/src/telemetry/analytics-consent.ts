const denied = new Set(["0", "false", "no", '"0"', '"false"', '"no"']);

export function permitsAnalytics(token?: string) {
  if (
    ["1", "true", "yes"].includes(navigator.doNotTrack ?? "") ||
    ("globalPrivacyControl" in navigator && navigator.globalPrivacyControl === true)
  )
    return false;
  const prefix = "__ph_opt_in_out_";
  const isConsentKey = (key: string) => (token ? key === prefix + token : key.startsWith(prefix));

  try {
    return (
      !Object.keys(localStorage).some(
        (key) => isConsentKey(key) && denied.has(localStorage.getItem(key) ?? ""),
      ) &&
      !document.cookie.split(";").some((item) => {
        const cookie = item.trim();
        const equals = cookie.indexOf("=");

        return (
          equals >= 0 &&
          isConsentKey(cookie.slice(0, equals)) &&
          denied.has(decodeURIComponent(cookie.slice(equals + 1)))
        );
      })
    );
  } catch {
    return false;
  }
}
