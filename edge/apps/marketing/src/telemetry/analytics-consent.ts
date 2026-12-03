const denied = new Set(["0", "false", "no", '"0"', '"false"', '"no"']);

export function permitsAnalytics(token: string) {
  if (
    ["1", "true", "yes"].includes(navigator.doNotTrack ?? "") ||
    ("globalPrivacyControl" in navigator && navigator.globalPrivacyControl === true)
  )
    return false;
  const key = "__ph_opt_in_out_" + token;

  try {
    return (
      !denied.has(localStorage.getItem(key) ?? "") &&
      !document.cookie.split(";").some((item) => {
        const cookie = item.trim();

        return (
          cookie.startsWith(key + "=") &&
          denied.has(decodeURIComponent(cookie.slice(key.length + 1)))
        );
      })
    );
  } catch {
    return false;
  }
}
