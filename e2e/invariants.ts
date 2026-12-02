import type { Page } from "@playwright/test";

export interface InvariantViolation {
	check: string;
	message: string;
}

export interface InvariantOptions {
	maxHeaderDriftPx?: number;
	minFontPx?: number;
	checkContrast?: boolean;
}

/**
 * Checks DOM, geometry, touch-target, typography, and WCAG AA contrast invariants across the
 * document and open shadow roots. Runs automatically in `e2e/app.spec.ts` in both light and dark themes.
 */
export async function checkKitInvariants(page: Page, opts: InvariantOptions = {}): Promise<InvariantViolation[]> {
	const maxHeaderDriftPx = opts.maxHeaderDriftPx ?? 2.5;
	const minFontPx = opts.minFontPx ?? 10.5;
	const checkContrast = opts.checkContrast ?? true;

	return page.evaluate(
		({ maxHeaderDriftPx, minFontPx, checkContrast }) => {
			const violations: { check: string; message: string }[] = [];

			const isVisible = (el: Element): boolean => {
				const cs = getComputedStyle(el);
				if (cs.display === "none" || cs.visibility === "hidden" || Number.parseFloat(cs.opacity) === 0) return false;
				if (el.classList.contains("sr-only")) return false;
				const r = el.getBoundingClientRect();
				return r.width > 0.5 && r.height > 0.5;
			};

			const walkAll = (root: Document | ShadowRoot | Element, visit: (el: Element) => void) => {
				const children = "children" in root ? root.children : [];
				for (const el of children) {
					visit(el);
					if (el.shadowRoot) walkAll(el.shadowRoot, visit);
					walkAll(el, visit);
				}
			};

			type Rgba = { r: number; g: number; b: number; a: number };
			const parseColor = (raw: string): Rgba | null => {
				const m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,/\s]+([\d.]+))?\s*\)$/.exec(raw.trim());
				if (!m) return null;
				return { r: Number.parseFloat(m[1]), g: Number.parseFloat(m[2]), b: Number.parseFloat(m[3]), a: m[4] === undefined ? 1 : Number.parseFloat(m[4]) };
			};
			const blend = (fg: Rgba, bg: Rgba): Rgba => {
				const a = fg.a + bg.a * (1 - fg.a);
				if (a === 0) return { r: 0, g: 0, b: 0, a: 0 };
				return {
					r: (fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / a,
					g: (fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / a,
					b: (fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / a,
					a,
				};
			};
			const resolveBg = (el: Element): Rgba => {
				const layers: Rgba[] = [];
				let cur: Node | null = el;
				while (cur) {
					if (cur instanceof Element) {
						const c = parseColor(getComputedStyle(cur).backgroundColor);
						if (c && c.a > 0) layers.push(c);
						if (c && c.a >= 0.999) break;
						cur = cur.parentElement ?? (cur.getRootNode() instanceof ShadowRoot ? (cur.getRootNode() as ShadowRoot).host : null);
					} else break;
				}
				let acc: Rgba = { r: 255, g: 255, b: 255, a: 1 };
				for (let i = layers.length - 1; i >= 0; i--) acc = blend(layers[i], acc);
				return acc;
			};
			const luminance = ({ r, g, b }: Rgba): number => {
				const lin = (c: number) => {
					const s = c / 255;
					return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
				};
				return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
			};
			const contrastRatio = (a: Rgba, b: Rgba): number => {
				const l1 = luminance(a);
				const l2 = luminance(b);
				return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
			};

			if (document.documentElement.scrollWidth > document.documentElement.clientWidth + 1) {
				violations.push({ check: "no-horizontal-overflow", message: `Horizontal overflow (${document.documentElement.scrollWidth}px > ${document.documentElement.clientWidth}px).` });
			}

			walkAll(document, (el) => {
				if (!isVisible(el)) return;
				const tag = el.tagName.toLowerCase();
				const cs = getComputedStyle(el);

				if (tag === "tk-header" && el.shadowRoot) {
					const l1 = el.shadowRoot.querySelector(".l1");
					const title = el.querySelector('h1[slot="title"]');
					if (l1 && title && isVisible(title)) {
						const rowBox = l1.getBoundingClientRect();
						const titleBox = title.getBoundingClientRect();
						const drift = Math.abs(titleBox.y + titleBox.height / 2 - (rowBox.y + rowBox.height / 2));
						if (drift > maxHeaderDriftPx) {
							violations.push({ check: "header-title-centered", message: `<tk-header> title vertical midpoint drifts ${drift.toFixed(1)}px from header row.` });
						}
					}
				}

				if (el.classList.contains("badge")) {
					const txt = (el.textContent ?? "").trim();
					if (!txt || /^[•·.*\-–—]+$/.test(txt)) {
						violations.push({ check: "no-empty-or-bullet-badge", message: `Visible .badge has empty/punctuation text "${txt}".` });
					}
				}

				if (el.classList.contains("icon-btn")) {
					const r = el.getBoundingClientRect();
					if (r.width < 35.5 || r.height < 35.5) {
						violations.push({ check: "icon-btn-target", message: `.icon-btn is ${r.width.toFixed(0)}x${r.height.toFixed(0)}px (min 36x36).` });
					}
				}

				if (tag === "select" || tag === "textarea" || (tag === "input" && !["checkbox", "radio", "range", "file", "hidden", "button", "submit"].includes((el.getAttribute("type") ?? "text").toLowerCase()))) {
					const fs = Number.parseFloat(cs.fontSize);
					if (fs < 15.9) violations.push({ check: "input-no-ios-zoom", message: `<${tag}> font-size ${fs.toFixed(1)}px (< 16px triggers iOS zoom).` });
				}

				const hasDirectText = [...el.childNodes].some((n) => n.nodeType === 3 && (n.textContent ?? "").trim().length > 0);
				if (hasDirectText) {
					const fs = Number.parseFloat(cs.fontSize);
					if (fs < minFontPx) violations.push({ check: "min-font-size", message: `<${tag}> text has font-size ${fs.toFixed(1)}px (< ${minFontPx}px).` });
					if (
						checkContrast &&
						(el.classList.contains("btn") || el.getAttribute("aria-pressed") === "true" || el.getAttribute("aria-selected") === "true" || (tag === "button" && !el.hasAttribute("disabled")))
					) {
						if (!el.hasAttribute("disabled") && el.getAttribute("aria-disabled") !== "true") {
							const fg = parseColor(cs.color);
							const bg = resolveBg(el);
							if (fg && fg.a > 0.8) {
								const ratio = contrastRatio(blend(fg, bg), bg);
								if (ratio < 4.5) violations.push({ check: "interactive-contrast", message: `<${tag} class="${el.className}"> contrast ${ratio.toFixed(2)}:1 (< 4.5:1).` });
							}
						}
					}
				}
			});

			return violations;
		},
		{ maxHeaderDriftPx, minFontPx, checkContrast },
	);
}
