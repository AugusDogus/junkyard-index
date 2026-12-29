/**
 * Sets the theme before the first paint. It is text, not a function's source: pages render in a
 * Worker too, and its bundler would rewrite the function.
 */
export const themeScript = `(function initializeTheme() {
	const systemTheme = matchMedia("(prefers-color-scheme: dark)");
	function applyTheme() {
		let preference = null;
		try {
			preference = localStorage.getItem("theme");
		} catch {}
		document.documentElement.classList.toggle("dark", preference === "dark" || preference !== "light" && systemTheme.matches);
	}
	applyTheme();
	systemTheme.addEventListener("change", applyTheme);
	window.addEventListener("storage", applyTheme);
})()`;
