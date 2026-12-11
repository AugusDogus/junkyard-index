function initializeTheme() {
  const systemTheme = matchMedia("(prefers-color-scheme: dark)");

  function applyTheme() {
    let preference: string | null = null;

    try {
      preference = localStorage.getItem("theme");
    } catch {
      /* Storage may be disabled. */
    }

    document.documentElement.classList.toggle(
      "dark",
      preference === "dark" || (preference !== "light" && systemTheme.matches),
    );
  }

  applyTheme();

  systemTheme.addEventListener("change", applyTheme);

  window.addEventListener("storage", applyTheme);
}

export const themeScript = "(" + initializeTheme.toString() + ")()";
