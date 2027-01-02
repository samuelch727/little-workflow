/** False while nobody can see the page. An app outside the browser has no `document`, and runs this code only while it is open. */
export const isVisible = () => typeof document === "undefined" || document.visibilityState === "visible";
